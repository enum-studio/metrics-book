# Threat model

This file says what the stack protects, from whom, where trust changes
hands, which control holds each boundary, and which risks are left. The
spec's Security section is its summary. A change that moves a boundary
updates this file in the same pull request (the last section says when).

Each control lands in the same change as the thing it guards: no route
ships before its credential check and its authorization test, no container
before its hardening. A control that is listed here but not yet built
guards nothing, so nothing it would guard may exist yet either.

## Assets

Better Auth's tables hold credentials as digests or public keys, with the two
approved exceptions in `docs/decisions/auth.md`: the token issuer's private
signing key, encrypted under AUTH_SECRET, and session tokens, usable only with a
cookie signed under AUTH_SECRET. Password sign-in is off unless `stack.yml`
declares it; then `password_credential` holds one scrypt hash per password
person and `password_link` the SHA-256 digests of one-time set-password links,
never in Better Auth's `account.password`, which a CHECK keeps empty
(`docs/decisions/password_sign_in.md`). Backups hold audit and run records; B10
lists the session, issuer-key, token, password and link rows excluded from
archives.

| Asset                                        | Where it lives                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The harm if it is lost                                                                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Warehouse data: raw tables and marts         | `build.duckdb` on the `build` volume, Parquet on the `marts` volume, or the `warehouse` database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | an organisation's sales, customers and costs read by someone without the right; or numbers altered so decisions go wrong                                                                                                                                                           |
| Credentials                                  | Better Auth's tables in `metrics_book` (digests and public keys, the encrypted issuer signing key and cookie-bound session tokens); CLI device tokens at `~/.config/mb/credentials.json` (0600 under 0700), caller-local private JWKs and one-time API-key output files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | an attacker gets a person's or a service account's access                                                                                                                                                                                                                          |
| Secrets                                      | age keys on the VM (`/etc/metrics-book/age/<container>.key`, mode 0400); `secrets/<container>.enc.yaml`; each process's environment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | source systems, the warehouse, sign-in providers and embedding accounts opened to an attacker                                                                                                                                                                                      |
| The clipboard, for at most 45 seconds        | the system clipboard after `mb secrets copy`, and before `mb secrets set --from-clipboard`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | a copied value readable by any local process                                                                                                                                                                                                                                       |
| The operator's age key and Infisical session | `operator.key` on the trusted launch host; the operator's Infisical session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | host processes running as the operator, including an agent, can read every secrets file or permitted Infisical folder                                                                                                                                                              |
| The audit log                                | `audit_event`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | who saw what can no longer be shown                                                                                                                                                                                                                                                |
| Definitions                                  | git: pipelines, models, metrics, terms, reports, policies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | a policy loosened or a metric redefined without review                                                                                                                                                                                                                             |
| Records                                      | `record_type`, `record` and `record_version` in the app database: notes and annotations people write on entities and metrics, each change a new version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | a record written outside its type, by someone who may not, or rewritten without trace; a field value leaked through the audit log                                                                                                                                                  |
| Run records and the job queue                | `run`, `run_step`, `job_request`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | jobs started by someone not allowed to; log tails leaking values                                                                                                                                                                                                                   |
| The catalog and what search spends           | `catalog_node`, `catalog_edge`, `catalog_sync`, `embedding_usage`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | names and descriptions of a dataset seen by someone who may not describe it; a node, edge or dataset list planted by a request; a spending record altered or back-dated                                                                                                            |
| Stored query results                         | `query_result`, `query_result_row` and `query_result_link` in the app database with anonymous reads expiring at 1 hour and other reads at 24 hours, hourly deletion and their data excluded from backups; dataset access is restricted to `api_rw`, without encryption beyond the volume                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | warehouse rows, including restricted datasets, exposed through the app database, backups or downloaded local CSVs                                                                                                                                                                  |
| Report previews                              | `report_preview` holds real numbers in the app database; the renderer removes obsolete rows after a passed batch; the backup job excludes its data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | an old render or a backup reveals numbers under superseded access                                                                                                                                                                                                                  |
| Record narrows                               | A record's `narrow` holds dimension values an author wrote, stored as written. Every read and export the API answers it through, the page's notes, `GET /api/v1/records/<type>` and its history, MCP's `get_metric` and values notes, and a PDF render, masks each value per reader: the API takes the tags of the dimension behind each key from the tag catalog a query reads, with the key's breakdown binding, in one repeatable-read snapshot released before it decides them once through Cerbos, masks with the query service's functions and key, lists each in `masked_fields` and records the decision in the read's `audit_event`, a refused read's too, with empty lists when no key carries a tag. A dimension takes its published tags and those of the columns its `reads` edges name, the served run's declared tags included, so a column tagged in the generation anfra serves masks a narrow before the catalog sync, as it masks a query; a dimension with no edge takes every tag of its model. A dotted key for a model the catalog knows takes that model's tags; a key naming no model, or with no dot, takes every tag of the catalog. A `deny`, unfit or unknown tag, a lineage-flagged column and a `null` mask leave the value out. A filter or row rule on a masked key is refused, as a query refuses a filter or row rule on a masked column, so equality cannot probe it; the history answers a row rule on a masked key like a missing record, so a hidden id and a missing one answer alike. A write that narrows a record by a key masked for the writer is refused with `masked_field_filter` (`masked_field_denied` for `deny`) before Postgres compares it with any record: a query gives no keyed hash of a value the caller chooses (a literal over a tagged model is refused, one reading no relation is shown as itself), so a narrow read back masked must not either, and a budget refusal cannot answer whether a held period matches a guessed value. Budget refusals (`records.split_value_case`, `split_and_total`, `split_conflict`, `period_overlaps`, `period_taken`) name the record holding the period by id, grain and dates, and its split by dimension, never by value. A PDF render folds its notes' decision into the export's (`page_export_note_masking`), and the release rechecks it. A write refuses a masked narrow before it checks the writer's row rule, so the refusal is one answer for a value inside the rule and one outside it. Two exits are outside this masking. The budget publish writes a split's value to the warehouse as `_split_value`, so the project must tag that column itself; `mb check` warns with `policy_tags.split_by_tagged` on a split by a tagged dimension. The admin audit log (`audit-read.ts`) returns record write rows with the raw `after.narrow` to readers with `read_audit`; the shipped policy lets admins unmask every tag, so only a project that removes that grant is exposed. It is a known exception, to be fixed in a follow-up | an author's tagged value reaches a reader who may not unmask its tag; a filter on a masked key reveals a value by equality; a budget refusal shows another record's split value; a writer reads back the mask of a value they chose; a history refusal confirms a hidden id exists |
| Catalog row previews                         | `catalog_model_preview` holds at most 50 rows and 12 reviewed fields per allowed model or raw table, under the current catalog and warehouse publication. Backups exclude its data. A column's policy tags decide what each reader sees of it, per request: the API decides the tags of the columns it would show once through Cerbos, computes each mask on the server with the query service's functions and key, and records the decision in the request's `audit_event`. A column whose tags the reader may unmask shows real values. A `deny` mask, a tag whose mask does not fit the column, a tag with no `policy_tag` node and a `pii` flag no `pii` tag stands for keep the column out. Stored rows are never masked, so the stored body holds the real values of every column it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | a row, private field, or superseded warehouse generation reaches a reader who may only see relation metadata; a tagged column's real value reaches a reader who may not unmask its tag                                                                                             |
| Model column profiles                        | `catalog_model_profile` holds the latest successful aggregates for up to 12 approved columns (8 KiB) in customer projects. The synthetic sample project uses separate `catalog_demo_profile_binding` rows for aggregate capture, with at most 128 columns and 128 KiB per relation. The binding identifies the serving publication, catalog sync, columns and dataset scope. It carries no preview rows. The raw-table profile endpoint only reads saved synthetic results. The API rechecks current column visibility and all contributing datasets before disclosure. `catalog_model_profile_history` retains aggregates for up to 20 publications per model. A private database trigger maintains history while the API role only reads it. One job is active at a time. History uses the current model's approved dataset and column scope. The API withholds small typed count breakdowns and sensitive format inferences. Exact numeric cut points and time bounds are saved only for approved synthetic fields or compatible declared numeric/time roles on approved real preview columns. Reads recheck current role and withhold small bucket splits. Key multiplicity, text lengths and format validity carry counts only. Backups exclude saved profiles, profile history and demo bindings. Each read renders the stored profile per reader: a column with a tag masked for the reader shows only its null, non-null and distinct counts, with no classification, metric, top value, distribution, minimum or maximum; a column with a `deny` or unfit tag, a `pii` flag no `pii` tag stands for, or no catalog node is left out, even of a profile stored before it was withheld; a reader who may unmask every tag sees everything. The tags are decided once per request and recorded in `audit_event`; the profile never stores a masked value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | a row value or an aggregate for a restricted contributor appears in a persisted result; a sample, top value or range of a masked column reaches a reader who may not unmask it                                                                                                     |
| Order of masked measures | A measure or metric whose policy tag is `count_only` or `deny` for a reader shows no real value, and nothing in its plan may rank by it either. The masking check (`verifyMaskedPlan`, `apps/api/src/semantic/masked-plan.ts`) refuses before anfra runs the plan, with `masked_field_use` or `masked_field_filter`, every place an aggregate it may carry decides order or membership: `ORDER BY`, `HAVING`, `WHERE`, an inline or named window's `ORDER BY`, `PARTITION BY` and frame, an `ORDER BY` inside any call, an aggregate's `FILTER`, and the key of `max_by`, `min_by`, `arg_max` and `arg_min`. A tag the api cannot place on a column, a measure's or metric's own tag, marks every aggregate of the plan. `allowed` aggregates run on real values and pass. Until 12 December 2026 an inline window's `ORDER BY` or `PARTITION BY` was not checked, so AQL's `rank(order: <metric>)` returned the order of a `count_only` measure whose own tag sat on no column | a rank, a pick by key or a partition reveals the order or a threshold of a measure its tag hides; repeated probes rebuild its values |
| dbt tests and their results                  | `catalog_dbt_test` holds each test attached to one model, replaced with the catalog; its arguments can hold data values, such as `accepted_values` lists. `dbt_test_result` holds dbt's status, failure count and message per test per build, from `run_results.json` only: the runner never reads failing rows, and keeps the message only for `fail` and `warn` in dbt's fixed form, `Got N results, configured to fail if != 0`, after removing NUL and lone surrogates, redacting and cutting it to 500 characters. Any other message, such as an `error`'s database error quoting a value, is stored as null; operators read it in the run's redacted dbt output. Bench runs record no results. Results older than 90 days are deleted in the recording transaction, except each test's newest; the database stamps `recorded_at`. jobs_rw inserts and deletes, api_rw only reads, and backups include both like the catalog and run records. `catalog_model_test_scope` holds, for every tested model, the contributing datasets the catalog sync computed (`model_dataset_scope`, ancestors included), bound to that sync; a model with a hidden ancestor or one in no dataset gets no row. The same roles apply and backups include it. `catalog_dbt_test.datasets` holds each test's own scope, written in the same transaction: the union of every node in the test's manifest `depends_on.nodes`, a relationships target included (`scopes_of_tests`), null when one cannot be named. `catalog_dbt_test.description` holds the test's yml description or a singular test's leading Jinja comment, redacted. `catalog_dbt_test_sql` holds a test's published SQL with the datasets it requires, replaced with the tests and left out of backups as `catalog_model_sql` is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | a failure count, message or accepted value seen by a reader who may only see that a test failed; a result kept past retention or back-dated into it; a scope narrower than the model's ancestors or the test's dependencies, or one from another sync or git SHA, granting details |
| Password hashes and set-password links       | `password_credential` (scrypt, N=16384, r=16, p=1, 64-byte key, 16-byte salt) and `password_link` (SHA-256 digests of 32-byte tokens, 24 hours, single use); `access_owner` owns both, `api_rw` reaches them only through four SECURITY DEFINER functions (`password_link_issue`, `password_link_email`, `password_link_redeem` and `password_hash_of`; a fifth, `password_link_issue_local`, is granted only to `migrator` for the CLI's local links), backups exclude their data, and `backup_reader` holds MAINTAIN alone, so pg_dump locks them but reads no hash or digest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | a stolen hash is guessed offline; a live link sets a person's password and signs in as them                                                                                                                                                                                        |
| CSV link tokens                              | `csv_url` in REST and MCP answers; only SHA-256 digests and credential bindings in `query_result_link`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | anyone holding the URL can download that result for up to 15 minutes while the owner's access holds                                                                                                                                                                                |
| Availability                                 | the one VM                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the morning numbers do not arrive                                                                                                                                                                                                                                                  |

Raw dlt previews reuse the model preview cache and audit checks. The runner
samples an approved set of scalar columns from a physical dlt table only after
the package's load passed in the current publication. It checks dlt schema,
dbt source field declarations, visibility and classification before capture.
The API checks the current publication and requires both describe and query
for every consuming dataset, with row-scoped datasets excluded. Anonymous
readers can see only approved synthetic ecommerce samples from the core.

## Who is trusted

- The operator who holds the VM and the operator's age key. They can read
  everything, by design.
- The operator's age key stays on the trusted host that runs the provider
  wrapper and opens every container's secrets file. It never enters a service.
  An agent running as the host operator can read it and that user's Infisical
  session. That host user is inside this trust boundary; file modes do not
  isolate processes of the same user. Keep agents without that trust separate
  from the launch host and its operator session. What holds is a person
  approving the commands that matter (B9), not a file mode.
- The people who review and merge pull requests. `CODEOWNERS` makes Martin
  the required reviewer on the sensitive paths (`agents.md`, rule 3).

Everyone and everything else is an attacker below, or sits behind a
boundary.

## Attackers

| Attacker                                                       | Wants                                                                                                            | Main controls                                                                                                                                                                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anyone on the internet                                         | private data or writes; a token; server fetches                                                                  | only api exposed; two demo locks and an anonymous read allowlist; Cerbos and audit; invalid credentials refused; guarded fetcher                                                                                        |
| A signed-in person or service account                          | datasets beyond their role; admin                                                                                | Cerbos on every data request; people's roles resolved per request from Postgres, service-account roles from git; a refused dataset answers like a missing one; Cerbos `query` on every read; page and CSV limits; audit |
| A hostile MCP client                                           | a grant by deception; to steer the agent through data                                                            | the consent screen names the client and the redirect host; dynamic registration grants nothing; the connector is read-only, so injected text in data cannot write or delete                                             |
| A broken container                                             | the rest of the stack                                                                                            | separate networks, least-privilege database roles, per-container secrets, non-root read-only containers                                                                                                                 |
| The supply chain                                               | code or instructions inside the stack                                                                            | pinned versions and lockfiles, images by digest, skills and Actions pinned by SHA, scanners                                                                                                                             |
| The maintaining agent itself, or steered by injected text (B9) | nothing, but by accident a leaked secret or a weakened control; steered by injected text, whatever the text asks | the agent rules (`agents.md`), the security tests, the scanners, a security review on sensitive paths                                                                                                                   |

## Trust boundaries

The base containers are in `stack/compose.yml`. Only a warehouse requiring
outbound queries adds `compose.warehouse_gateway.yml`. Two internal networks
join anfra to a secret-free relay, and the relay to the gateway on egress.
Anfra and the gateway share no network. Anfra has no direct internet route.
The base stack's anfra, cerbos and postgres retain only internal networks.
`edge`, `egress` and `monitoring_egress` are not internal.

Residual risk: the api has an unguarded route to the internet through
non-internal `edge` (`stack/compose.yml`, `services.api` and `networks.edge`).
Dokploy also attaches api to non-internal `dokploy-network` for Traefik;
the default route may leave through that network instead of `edge`
(`apps/docs/src/content/docs/deploy/dokploy-coolify.md`, step 5).
Default Dokploy services share `dokploy-network`, creating a possible path
from a compromised api to the control plane. That host has not been checked.

Any code in the api process, including a compromised dependency, can send
anything it reads to any internet host. This includes request data and process
credentials (`apps/cli/src/metrics_book/secrets/core.yml`): `DATABASE_URL`,
`AUDIT_DATABASE_URL` (forged audit rows), `AUTH_SECRET`, `GITHUB_REVIEW_TOKEN`,
`GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_SECRET`, `OIDC_CLIENT_SECRET`,
`VICTORIAMETRICS_PASSWORD`, and the selected `OPENAI_API_KEY` or `GEMINI_API_KEY`.
`MIGRATOR_DATABASE_URL` permits schema changes during migration startup;
the server starts without it (`apps/api/Dockerfile`, final `CMD`).
Under Infisical, api's uid can still read the mounted machine identity after
startup, exposing its folder and future rotations (`stack/compose.yml`,
`services.api.volumes`; `stack/secrets/with_secrets.sh`, `infisical` branch).
`AUTH_SECRET` decrypts the token issuer's signing key; forged sessions and tokens
can outlive the process compromise until stolen keys are invalidated
(`docs/decisions/auth.md`, "The OAuth provider for MCP clients").
It also derives, by HKDF with the label "metrics-book model test ids", the key
of the opaque dbt test ids, so its holder can confirm guessed test arguments
behind those ids (`apps/api/src/services/model-tests.ts`, `modelTestIdKey`).
The guarded fetcher controls only calls through it, not arbitrary sockets
(`apps/api/src/http/guarded-fetch.ts`, `createGuardedFetch`).

Frozen production lockfile installs, scanners and code-owner review reduce this
risk, without runtime egress confinement (`apps/api/Dockerfile:56`;
`apps/cli/src/metrics_book/checks/builtin.py`, `osv_scanner` and `semgrep`; `.github/CODEOWNERS`).
The base Compose test pins every outbound network's exact members and
forbids `network_mode` and `extends` (`stack/tests/compose_security_test.py`,
`test_only_declared_services_join_networks_with_a_route_out`).
It does not check Dokploy's deployed networks or control-plane isolation.

Martin's deploy decision must cover every non-internal network attached to
api in the deployed Compose, including Dokploy's Preview Compose, not just
`edge`. Check the effective default route and peers before selecting rules
(`docs/decisions/infra_boundaries.md`, "Open deploy decision: api egress").
Both proposed controls use this destination inventory, only when enabled:

Allowed through a route out:

| Destination                                                                                                                                             | Code that calls it                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Google token `oauth2.googleapis.com/token`                                                                                                              | `apps/api/src/auth/providers.ts`, `socialProvidersFor`, through the pinned Better Auth Google provider                |
| Microsoft token `login.microsoftonline.com/<tenant>/oauth2/v2.0/token`                                                                                  | `apps/api/src/auth/providers.ts`, `socialProvidersFor`, through the pinned Better Auth Microsoft provider             |
| Configured OIDC discovery and its reviewed redirect targets, `token_endpoint` and `jwks_uri`; hosts may differ; only destinations requiring a route out | `apps/api/src/auth/providers.ts`, `oidcProviderFor`; `apps/api/src/auth/oidc-discovery.ts`, `checkOidcDiscovery`      |
| `api.github.com` for sync review                                                                                                                        | `apps/api/src/services/sync-review.ts`, `inspectSyncReview`                                                           |
| Configured Infisical domain, only with the Infisical provider                                                                                           | `stack/secrets/with_secrets.sh`, `infisical` branch's login and export                                                |
| Configured upstream DNS resolver, including Docker's DNS forwarding path                                                                                | `apps/api/src/http/guarded-fetch.ts`, `resolveAll` uses Node's `Resolver`; `apps/api/src/semantic/engine.ts`, `resolveEvery` uses Node's `lookup` for ANFRA_URL's own host only |
| Operator-configured public monitoring origin, only if used and accepted by B6's host-name checks                                                        | `apps/api/src/config.ts`, `readVictoriaMetricsUrl`; `apps/api/src/ops/monitoring-client.ts`, `createMonitoringClient` |
| Selected embeddings host: `api.openai.com` or `generativelanguage.googleapis.com`                                                                       | `apps/api/src/embedding/embedder.ts`, `createQueryEmbedder`                                                           |
| Replies on established connections from the trusted reverse proxy, including Traefik on a shared network                                                | `stack/compose.yml`, `services.api.ports`; `apps/docs/src/content/docs/deploy/dokploy-coolify.md`, step 5             |

Google and Microsoft key endpoints are excluded because `socialProvidersFor`
sets `disableIdTokenSignIn: true`. With Better Auth 1.7.12, `getUserInfo`
only decodes their ID tokens; `verifyProviderIdToken` is not reached.
Do not allow `www.googleapis.com`: it also serves Cloud Storage uploads.

CIMD: the proposed allowlist breaks fetching caller-chosen public metadata
and key URLs. No arbitrary-host exception is proposed
(`apps/api/src/auth/oauth.ts`, `clientMetadataFetch`).

Outside the outbound HTTP allowlist:

| Destination                              | Connection policy                                                                                                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres                                 | `app` by default; `readDatabaseUrl` in `apps/api/src/database-url.ts` checks the operator's `DATABASE_ALLOWED_HOSTS` for app, migration and audit URLs, including managed Postgres |
| Cerbos                                   | `app`; `apps/api/src/config.ts`, `readCerbosUrl`                                                                                                                                   |
| anfra                                    | `query`; `apps/api/src/semantic/engine.ts`, `createSemanticEngine`                                                                                                                 |
| Default VictoriaMetrics                  | `monitoring`; `stack/compose.yml`, `services.api.environment.VICTORIAMETRICS_URL`                                                                                                  |
| Replies to the jobs-side report renderer | `report_preview`; `stack/runner/src/metrics_book_runner/jobs/report_previews.py`, `run`                                                                                            |

A host IP rule only narrows egress. `api.openai.com` uses Cloudflare and
Google APIs share front-end addresses, so allowed IPs can serve other hosts.
The allowed resolver also permits DNS tunnelling. Review IPv6 and stable
network identity as part of the deploy decision; allowed destinations can
still receive stolen data.
The stronger option removes api's direct route: move the publishing role to
a proxy on `edge`, retain only internal api networks, and send outbound calls
through a gateway that allowlists host names, following
`stack/compose.warehouse_gateway.yml` and its `warehouse_gateway` pattern.
Constrain DNS too. On Dokploy, attach the proxy to `dokploy-network` and target
it from Traefik; api must not retain that network.
Under Option 2, Traefik must share no network with api, including `monitoring`;
scrape it through a network api does not join.
Neither option is implemented here; Martin decides before deployment.

This separation describes Compose. Railway has one private network: every
service can reach every other service, and Compose's read-only roots and
capability drops do not carry over. Database roles, per-service secrets,
Cerbos, api authentication and guarded fetches still apply. Railway images now
bake in Cerbos configuration, Postgres initialization and anfra's data source.
The data source contains no password; Postgres credentials remain runtime
environment variables. On the planned BigQuery warehouse the baked data source
holds the project id and no key. On the planned Snowflake warehouse it holds
the account host, reader user, database and warehouse, and no key.
`mbr write-data-source` refuses with `image_build_holds_credential` when a
warehouse owner or reader credential variable is set during the build. The
Railway image also packages a credential-free template, reader marker and link
to `/run/anfra_credentials/data_sources.yml`. Its entrypoint renders the runtime
reader onto anfra's private tmpfs, mode 0600, and removes it from the environment.
Cloud images refuse startup unless this private tmpfs is mounted.
Real cloud login and Railway's tmpfs mount remain unproven. The images disable
anfra apps and MCP and hide error causes. Local Postgres image and API tests
cover that packaging. Building the Railway target with a BigQuery or Snowflake
`stack.yml` remains unproven. Railway's platform
behavior remains NOT PROVEN until Martin completes steps 4 to 6 of
`apps/docs/src/content/docs/deploy/railway.md` and the "For Martin to verify on
Railway" checklist under B12.

The dev overlay assigns each network a separate /28 inside a checkout-specific
/24 from 10.0.0.0/8, avoiding Docker's small automatic address pools. Network
membership and internal isolation are unchanged. A hash collision or an
overlapping existing subnet makes Docker refuse startup.

```
                            internet
                               |
 B1 ===========================|=================================                               | 443, TLS at the reverse proxy
                               | edge
                            +-----+    B6: guarded fetcher
                            | api |-------------------> sign-in providers,
                            +-----+                     CIMD documents,
                       app  /  |  \  query              embedding providers
 B2 ==================/========|===\============================== B3
            +--------+         |    +-------+
            | cerbos |         |    | anfra |<----------------+
            +--------+         |    +-------+                 |
                          +----------+                        |  B5: anfra reads
                          | postgres |                        |  the store, read-only
                          +----------+                        |
                               | data                         |
 B4 ===========================|==============================|==                   +------+    |    +------------+            |
                   | jobs |----+----| serve_init |            |
                   +------+         +------------+            |
                      |  \                |                   |
                      |   \ writes        | writes            |
                      |    \ marts,       | serving files,     |
                      |     v anfra_config v anfra_config      |
                      |  +------------------------------------+
                      |  | volumes marts and anfra_config     |
                      |  +------------------------------------+
                      | egress
 B7 ==================|==========================================                      v
             sources, embedding providers

 B8: git, images, dependencies, skills and Actions, into every container
 B9: tool output, query results and third-party skills, into the agent
 B10: the VM itself: Docker, the age keys, the operator
```

### B1: the internet and the api

`/docs` and `/docs/` are public. `apps/api/src/spa/docs.ts` loads only
regular files of allowed types into a fixed map at startup, capped at 5,000
files and 64 MiB. GET and HEAD match that map without joining a request path
to disk. Symlinks and unknown file types stop startup. The docs CSP permits
only local resources and hashes of the build's inline scripts, with WASM for
search; forms and framing are refused. The public-paths test forbids another
handler under this prefix. Docs hold no project data or credential operation.

The public sample demo can authenticate a request without a credential as
`anonymous:anonymous`. Both `access/anonymous.yml` and
`ALLOW_ANONYMOUS_ACCESS=1` must open it; the flag without the file stops
startup and both open produce one startup log line. The public-paths list
stays unchanged. A separate method and path list grants only catalog,
search, metric, report and query reads, MCP, me, and the SPA's public read
screens and assets. New routes default closed. Cerbos and the data audit
still apply. The named Settings and Administration URLs, including the quality
settings screen and the warehouse
resources screen, return the SPA shell.
The browser uses bundled synthetic settings for the anonymous demo identity.
Admin, account preferences, ops and job data APIs and settings writes still
require their normal credentials.
Invalid Authorization headers, API keys and dead session cookies never
fall back. A dead screen session redirects to sign-in. Sign-in stays for
assigned operators; dynamic registration and CIMD are disabled. Anonymous
query results share one principal; their CSV URL
uses the normal result route and needs no minted credential. Browser theme
stays in local storage. The required `anonymous_access` check cannot be named
in `checks.off` and runs on every change when the file exists. It compares all
files under pipelines, transform, semantic, access/policies, jobs, terms and brand byte for
byte with the installed sample template or mb init, including the full report palette
block from the shipped template. It requires the default DuckDB warehouse,
no search provider and no project secret declarations, including paid keys.
A project-added filler line or a project that removed the sample refuses
anonymous access.
`mb build` checks first and bakes only checked anonymous configuration into
the api image. Startup checks a nonempty dataset catalog with every dataset
template-labelled; it emits one warning naming those checks.
The demo must start from a fresh volume. Converting a real project in place
can retain old warehouse rows even when its files match the sample. A
custom Dockerfile written on purpose can bypass the build check. Neither
check proves the contents of an existing volume. API search disables embeddings while the demo is open. The CLI can send no credential on reads; a 401 still asks for login.
The check prevents mistakes, not an owner deliberately opening their own data.
The lock only names installed templates; their sample marker, version, bytes and
hub packages come from the installed mb. No secret files are allowed, apart from
the empty directory marker written by mb init. Generated outputs excluded from
images are ignored; the shipped dbt package lock is compared. Startup refuses
MB_SEARCH_PROVIDER and requires every catalog label to name a shipped sample
template. It cannot inspect warehouse rows.
An owner can deliberately bypass the build check with a stock Dockerfile's
ANONYMOUS_ACCESS build argument, a volume mounted over
/project/access/anonymous.yml on a closed image, a compose override mounting
another volume, a changed mb or a custom Dockerfile. Every bypass also needs
ALLOW_ANONYMOUS_ACCESS=1. Always start the demo from a fresh volume.

Tests: `apps/api/src/auth/anonymous_security_test.ts` and
`apps/cli/tests/checks/anonymous_access_security_test.py`. The anonymous flood boundary below limits server work before data access.

Crossing: people's browsers, MCP clients, the CLI and service accounts.

Catalog, tree, lineage, search, dataset-describe and report metadata text share
one tokeniser and per-snapshot Set lookups. Report descriptions are redacted
before their first sentence becomes `answers`, for both REST and MCP reads.
Catalog keys never become regex source, and
replacement text is not scanned again. Structured metric references (`[[...]]`,
full `metric:` and template ids, and known-dataset-qualified keys) are removed
when unreadable or missing. Public template namespaces stay separate from the
project; a visible metric key does not authorize an unreadable qualified id.

Definition AQL tokenises string literals and `//` comments whole. Literals stay
as written; a comment's body uses prose redaction. Function names, named
arguments, syntax words and bare visible model names are preserved. Visible
models' qualified references stay, including measures with no catalog node,
unless the reference names a known field that is not visible. Bare hidden
metric keys are removed unless they name a visible field of the definition's
own model. Except for the AML column syntax below, a token containing any part
known as a model, dataset, raw table,
source or resource in any scope, including unreadable ones, follows the existing
reference rules. Every part of raw-table ids is covered, including the table
name after its schema. The tokenised suffix of a hyphenated name also counts
as known. Field names do not enter this set. For unknown qualifiers, the
answer depends only on text shape, never hidden metric state, so deleting a
hidden metric cannot change it. Only prose preserves email domains after `@`,
all-single-letter abbreviations and the file/domain endings in `PROSE_ENDINGS`.
AQL stays strict. Shape exceptions apply only to unprefixed tokens.
Inside `{{ }}`, the column name in unprefixed, two-part `#SOURCE.column` shows
as written in both modes because a reader of that model's definition may see
its columns.
Other unknown interpolated references stay redacted. A project's
`foo.bar` in prose reads "another metric", which costs a clumsy sentence and
leaks nothing. A raw table named `orders` makes `orders.csv` read "another
metric" too. A hidden metric name in an otherwise unknown listed shape, such
as `secret_margin.csv` or `@secret_margin.orders`, stays as written. Hiding it
would depend on hidden metric state and introduce an existence oracle. Only
people with git access write this text. Bare hidden metric keys
and hidden local keys with kind or template prefixes are removed in any case
variant, except for visible model names and known dataset names in those
prefixed forms. A visible field's own name stays in its prose. Apostrophes and
backslashes do not shield prose words.
Prose may therefore differ with a hidden metric present or absent: "another
metric" can tell a reader that hidden content was mentioned. This is accepted.

This does not remove a metric's label, a key inside a longer word or encoded
form, or every dataset name next to a redacted metric. Descriptions are reviewed
in git; text redaction does not authorize arbitrary prose word by word.
The optional, nullable `defined_in` is the containing dataset's AML path, read
through the catalog visibility filter. An older API may omit it. It names a git
file and grants no read or write operation.

- The nine catalog REST endpoints under `/api/v1` authenticate for the API
  resource before validating input: search, metrics, datasets, terms, lineage,
  query, report listing, report details and report definitions. Every response
  has `Cache-Control: no-store`. Query POST also refuses a sent
  `Sec-Fetch-Site` other than `same-origin` or a foreign `Origin` on a
  request without a bearer credential, alongside the Origin guard, through
  the shared `sameOrigin` middleware.
- `GET /api/v1/catalog/sources` uses the same dataset visibility and metadata
  redaction as lineage for dlt packages, resources and loaded raw tables. Each
  returned node and each traversed parent must be visible. Reverse ETL
  inventory at `GET /api/v1/catalog/syncs` returns a bounded projection of
  the current build's declarations after the existing ops list authorizes
  live syncs, and the caller must be able to describe every listed dataset.
  Anonymous callers can see projected inert sample definitions for allowed
  datasets only. Neither response reads source code, credentials, destination
  URLs, or warehouse rows.
  Authorized operators can inspect field mappings and delivery receipts scoped
  to the current definition digest. Source load counts are limited to the
  current catalog revision and require access to every contributing dataset,
  with no row policies. The anonymous demo can display load history only for
  its checked sample ecommerce source and never returns live delivery receipts.

- Metrics, datasets and lineage can return refresh evidence for the current
  serving generation. Reading timestamps requires describe and query on every
  dataset reached by a node and an explicit unscoped dataset in the baked and
  published catalogs. A walk stops at withheld nodes and omits their labels
  and timestamps. No refresh facts are included with delegated export or
  preview credentials. A stale catalog cannot supply timestamps for another
  serving generation after publishing or rollback.

- `GET /api/v1/shell` and `GET /api/v1/pages/{path}` authenticate for the API
  resource before validating input, send `Cache-Control: no-store`, and are
  mounted only when the pages catalog is loaded. Cerbos decides a `page`
  resource (action `view`; attributes `path`, `group`, `audience`; policy
  `page.yaml`): `everyone` allows any role, a list allows those roles, admin
  sees every page, and a missing or mistyped audience is admin's alone. One
  batch call per request, failing closed with 503. The shell omits a page
  Cerbos refuses and a group left empty, so a hidden title appears nowhere
  in it. The Goals entry is open to everyone and needs no decision, so it
  never shows a team's group on its own: a group with `teams` whose only
  entry is Goals reaches only people who hold one of its teams, and admins.
  Otherwise its name and teams would reach a person outside the team. A hidden page answers `page_not_found` with the bytes of a page that
  does not exist; an entity page is reached by value (`customers/C-1042`
  resolves to `customers/[customer]`) and the value is never checked against
  the warehouse here. The page answer omits `audience`. Every read is written
  to `audit_event` as a `page` view, the same way a report read is; a
  nonexistent path is audited as a digest of the text sent, never the text.
  A path that names no page is still decided by one Cerbos call, so Cerbos
  down answers 503 for a missing and an existing page alike. A hidden exact
  page falls through to its entity page, as any other value does. A sub page
  is decided with its parent: Cerbos must allow the same action on both, and
  its `group` is its parent's shell group. A sub page whose parent is hidden
  answers like a missing page on every path that decides a page: the page,
  the shell, the family tabs, the page list, labels, previews, exports and
  MCP `get_page`. A sub page of an entity page takes its parent's parameter
  and dimension (the api refuses a catalog where they differ), is reached by
  the same value (`customers/C-1042/notes` resolves to
  `customers/[customer]/notes`) and every block query carries the same entity
  filter as its parent's; its family tabs carry the value the page was read
  for and grant nothing. The entity value is the reader's choice, a scope and
  not an access bound: Cerbos and row rules decide what each query returns. The shell and the family list only the sub pages the
  person may view, and a family with none of them is `null`. A page in a
  family asks one more batch call, for its family's sub pages. Filter values
  shared between pages stay in the browser's `localStorage` with the id of
  the person whose data the page shows (the viewed person during a view as
  another person), grant nothing, and are read or written only for that
  person and only once they are known. A session that ends without sign
  out leaves its entry in the browser until the next person's first write
  replaces it, but that person's pages never read it. Sign-out and the start
  or end of a view remove the entry. An open page's read can start from the
  HTML (`apps/web/src/boot.ts`, a script of its own under the same CSP): the
  SPA records in `localStorage` (`mb-early-reads`, 50 addresses, a week) the
  body of each read it sent whose filters are all in the page's address, so a
  record is a function of the address alone and never holds stored shared
  values. On a later load of that exact address, with the shared filters
  unchanged and no kept answer, the boot script sends that body to the read
  URL it builds from the address, never one from storage, so it can only send
  the open page's read. The api decides and audits it for the session like
  any read. The SPA takes the response only when its own read is the same
  URL and body, and cancels it otherwise. It is decided when the HTML loads,
  so a view as another person started in another tab meanwhile is decided as
  the identity the session had then, the same race the SPA's own read has,
  held a little longer. Sign-out, a session's end and the start or end of a
  view remove the records. A person's page HTML also carries the page's
  definition (`apps/api/src/spa/page-inline.ts`). For a GET of
  `/pages/<path>` with a live session and no `Authorization` header, the
  screen route asks `GET /api/v1/pages/<path>` in process, through the whole
  app, with the browser's own headers and connection and only `Accept` set to
  JSON. So the definition is authenticated, rate limited, decided by Cerbos
  and audited exactly as the SPA's own request, which the SPA then does not
  send when it takes the block. The app's script is async, so it can run
  while the HTML is still arriving; an ask for the open page then waits for
  the document. The SPA reads the block once, leaving it for the boot
  script, and takes it only as a
  `type="application/json"` script that is a child of `<body>` itself,
  where the parser puts it, never from inside what the app draws, and only
  for the page the browser is still at; any other ask goes to the API as
  before (`apps/web/src/pages/page-inline.test.ts`). The in-process request carries the
  browser's abort signal, and the HTML waits for it at most two seconds
  before it is sent without the block. A definition that arrives later is still
  decided and recorded; the SPA then asks for its own, a second row. The answer, a refusal included, goes in a `type="application/json"`
  data block after the app's scripts, with every `<` and both line
  separators escaped, so no text in a definition can end the block; nothing
  in it runs and the CSP is unchanged. Anonymous and demo HTML, a HEAD,
  every other screen and a dead session carry nothing and ask for nothing,
  and the HTML stays `no-store`. Beside a definition the API allowed, at an
  address without a query, the block holds the read body the SPA builds for
  that address (`pageReadRequest` in `@metrics-book/charts/page-queries`,
  shared by both). The boot script takes the block by the same rule, a child
  of `<body>` itself, and sends it as the early read only when the
  tab has no usable record for the address, keeps no answer for the page and holds
  no stored shared value of one of the page's filters. It is the browser's
  own read, decided and audited like any read, and the SPA takes it only on
  the same URL and body. Tests: `apps/api/src/spa/page-inline_security_test.ts`,
  `apps/web/src/pages/early-read.test.ts`. The HTML's head preloads
  `/api/v1/me` and `/api/v1/shell` (`apps/web/index.html`): the browser's own
  requests with its own cookie, through the same route, decision and audit as
  the app's, sent as the head is read, and nothing is carried in the HTML.
  Where the browser reuses the preload, the SPA's request takes its answer;
  where it does not, the SPA asks again, a second decided and audited read.
  Where reused, the answer is bound to the cookie when the head was read, as
  the HTML's theme and page block are: a sign-in as another person from
  another tab is caught at the next reload, a sign-out at the next 401. Calls a page's first figure does not need wait for
  it or for the read to finish, at most three seconds
  (`apps/web/src/api/after-first-figure.ts`): they
  are delayed and never changed, and one still held when the page is left is
  not sent. Holding them holds no other call's decision or audit, and not the
  view-as banner; each is decided and audited when it is sent. The SPA keeps the answers it read in
  the tab's `sessionStorage` so a reload shows them at once
  (`apps/web/src/api/kept-answers.ts`), each keyed as its screen asked it,
  filter values and reader included. They are the answers the api already
  decided, audited and masked for that account, as JSON (a page read's Maps
  as entry lists). Never kept: whom the tab views as, the admin screens'
  people, access, service accounts, recipients, audit and team
  curation (the person's own home is kept), a page read that
  has not finished, and a query read as `staleTime: "static"`, which would
  not be asked again. A reload puts them back only after a fresh
  `/api/v1/me` names the same account, before anything renders; a different
  account, an ended session or a failed check drops them all. An answer read
  more than an hour before is not put back, and a new release drops them.
  Inside the project's fresh window (`shell.yml` `cache.fresh_seconds`, 0 to
  3600, default 300) an answer is shown again without asking the api, so no
  Cerbos decision or audit row is made for that showing: the answer was
  decided and audited when it was read, and only that tab shows it again.
  The window also applies to in-memory answers as the 30 s default did
  before. It ends early when `GET /api/v1/cache` answers another version:
  a digest of the served run and its time, the newest passed catalog sync,
  the api process and the reader's own kind, id, roles and row rule values.
  The route needs a credential, reads no data, writes no audit row, names
  none of those values, and is open to a view as someone else like the
  shell. It is a deliberate exception to rule 5: it makes no Cerbos decision
  and writes no `audit_event`, because it reads no data and answers only this
  digest. The tab asks it every minute while visible and on returning to it,
  so a publish or a change to the reader's access shows within a minute; a
  revocation through Cerbos policy alone reaches the tab with the deploy
  that ships it. Outside the window, or under another version, a kept answer
  is shown and asked again; if that ask fails, a 403 included, the answer
  put back is dropped rather than shown beside the error. Sign-out, an ended
  session's redirect and the start or end of a view remove the entry and
  keep nothing more on that page.
  Accepted by Martin on 9 December 2026: the api marks these answers
  `no-store`, but the kept copy sits unencrypted in the browser profile,
  which browsers write to disk to restore a session or a closed tab. Until
  sign-out it is readable by script on this origin (the CSP allows scripts
  from self only) and by anyone who can open the profile. The hour limits
  only what a reload puts back: the bytes stay in the profile until the tab
  writes over them, signs out, or is closed and no longer restorable.
  Showing an answer again inside the fresh window without a new decision
  was asked for by Martin the same day: a revocation is bounded by the
  minute's version check, not by the window. A second tab of the same
  browser shares the session cookie: when that tab signs in as someone else
  or starts or ends a view, this tab reads the new account's answers into
  memory before its own `/me` is asked again. Every `/api/v1` answer names
  whom it was read for in `x-answered-for` (`apps/api/src/app.ts`,
  `readerOf` in `apps/api/src/access/reader-shape.ts`): the kind, id and
  access version of the principal the route resolved, the person viewed as
  during a view. The header is the reader's own name as `/api/v1/me` gives
  it; it reaches only that reader's browser and names no one else. The tab
  keeps answers for one reader only (`apps/web/src/api/kept-answers.ts`): a
  second reader, or one its account is not, makes it forget every kept
  answer and page and keep nothing more until the page goes away, before
  that answer reaches a screen. So answers read during a view are kept only
  under the viewed person's name and version, never under the admin's, and
  an admin reloading after a view ends gets none of them back. An answer
  without the header, as a route refused before it resolves a principal
  sends, says nothing and carries no data. The boot script's early read is
  heard as it is adopted, and the page definition a person's HTML carries
  names its reader in the block (`reader`, `apps/api/src/spa/spa.ts`),
  heard before it is drawn. Tests:
  `apps/web/src/pages/last-view_security_test.ts`,
  `apps/api/src/auth/impersonation_security_test.ts`.
  Beside them the tab keeps, in sessionStorage `mb-last-view`, the HTML of
  up to three pages as it drew them when each settled, all three under 1.5
  million characters, for the account and build that drew them and for an
  hour (`apps/web/src/pages/last-view.ts`). The account is kept with its
  access version: `/api/v1/me` reports `access_version`, the digest of the
  reader's roles and the attributes row rules and masking read
  (`apps/api/src/access/reader-shape.ts`, the key the answer warm-up reads
  by), and the kept answers carry the same owner. On a reload of one of those
  addresses the boot script (`apps/web/src/boot.ts`) asks `/api/v1/me`, and
  only when it names the same account with the same access version paints
  that HTML into an inert, `aria-hidden` layer over the app, marked
  "Updating…" until the app's own page replaces it; a different account, a
  changed access version, an answer without one, an ended session (401) or a
  failed check removes every kept page, and the kept answers go at the app's
  own check. A tab keeps the access version it started with: a profile
  answered later, as when the theme is saved, keeps it, and one whose
  version moved makes the tab forget all it kept. The access version is a
  16-character digest shared by every reader of the same shape, returned to
  that reader's browser and to a declared app holding `profile` for them. It
  names no one; whoever holds it could confirm a guess of that reader's roles
  and attributes, and learns nothing about anyone else's. It does not move
  when a policy, a row rule or a policy tag changes in git; a page painted
  across such a deploy shows numbers the reader could see when it was kept,
  until the app's own read replaces it. The HTML is the app's own drawing of
  answers the tab keeps anyway, so it shows nothing a reload of kept
  answers would not, and it carries the person's name from the shell the
  same way. It is parsed in a `<template>`, so nothing in it runs or loads
  while it is checked. Every element that could load or run (scripts,
  frames, objects, links, `meta`, `base`, styles, forms, media) and every
  event handler, `href`, `srcset`, `action`, `id`, `name` and `for` is
  removed when it is kept and again when it is painted, since storage is not
  trusted; inline styles are set through CSSOM, which the CSP allows, and
  `default-src 'self'` stops any `url()` in them from reaching another host.
  The app removes the layer when its own page settles, fails, is refused or
  is left, and the boot script removes it after 10 seconds whatever
  happens, so a refused page shows the layer at most until its refusal
  renders. Sign-out, an ended session's redirect and the start or end of a
  view remove it with the kept answers, and nothing more is kept on that
  page. The at-rest risk accepted on 9 December covers it too: the HTML sits
  in the browser profile like the answers it was drawn from.
  An answer whose screen sets a window of its own (the shell, home tiles,
  filter options) is asked again after every reload, so `fresh_seconds`
  bounds what a reload shows without asking. The version assumes one api
  process: several would each salt it differently and ask every answer
  again each minute, which fails safe. The anonymous demo does not check
  the version; its answers keep the default window in memory and are asked
  again after a reload. A badge or
  block naming a dataset the person may not describe is left out, and a
  section it empties. The home's key numbers (shell.yml `home.metrics`) are
  filtered by the same describe decision as the catalog tree, so the shell
  names no metric of a hidden dataset. Each home tile with a number makes
  one read through the values route, the anonymous visitor's included, and
  is decided and audited there like any values read; the browser paces
  them two at a time and retries a 429 after its `Retry-After`, at most
  three times. The public demo's anonymous caller reaches both routes
  and sees `everyone` pages and pages whose audience lists a role in the
  project's `access/anonymous.yml`, as with reports. Test:
  `pages_security_test.ts`.
- `POST /api/v1/pages/{path}/read` (page read, 2 December 2026) checks its own
  credential before validation, decides the page as `GET /pages/{path}` does
  and runs each planned query through the query service. The public demo's
  anonymous caller reaches it through `isPageReadRequest` on the door list
  (`apps/api/src/access/anonymous.ts`). "The page read, 2 December 2026"
  below holds the rest. Test: `page-read_security_test.ts`.
- `GET /api/v1/metrics/{name}/values`, including CSV, SVG and PNG, checks
  its own API-resource token, API key or browser session before validation.
  An MCP-audience token gets 401; a removed person's session gets 403.
  After authentication every request without a bearer credential refuses a
  sent `Sec-Fetch-Site` other than `same-origin` or `none`, or a foreign
  `Origin`, with 403, before catalog or query work, through the shared
  `sameOrigin` middleware.
  `none` permits a pasted CSV link. An absent header permits machine clients.
  Tests: `metric-values_security_test.ts` and the REST authorization matrix.
  A bounded lookup of the configured date and all breakdown members precedes
  the values query. Both call the query service, each with its own Cerbos
  decision and audit pair. The lookup has no date range and returns at most
  1,000 rows. Selected members reach AQL only as quoted scalar literals.
- `GET /api/v1/metrics/{dataset}/{metric}/bridge` and `.../drivers`
  (Metrics Book guides, 30 November 2026) check their own credential before
  validation and refuse a cross-site `Sec-Fetch-Site` as the values route
  does. They change nothing. The root and every tree term are read through the
  catalog service's `metricEdges`, which decides visibility like `getMetric`
  and writes one `describe` row per metric. A missing or hidden root answers
  `metric_not_found` with the same bytes. A term the caller may not see is
  `{ "visible": false }`: no name, label, value, reason or edge of it is read.
  A sum or product edge with any hidden term collapses, at every level of the
  bridge and in drivers, as the catalog tree and `where_it_sits` do: the
  answer carries the parent's own line and value and one `{ "visible": false }`
  term, and no visible sibling's name, value, share, points or position, since
  the parent less or over the visible terms would give the hidden one. The
  catalog resolves each term by its documented dataset and exact id, never by
  another visible metric's alias. Every value is one query service read, so
  Cerbos decides `query` on its dataset and `audit_event` records it, with the
  page export's row conditions when the principal is a page export. Metric
  names and dates in the AQL come from the catalog, and `from`, `to`,
  `compare_from` and `compare_to` are ISO dates at most 3,660 days apart;
  without dates the routes read a guide's last 90 days against the same days a
  year before. A bridge walks at most 6 levels and draws at most 40 lines in
  all, the asked metric's own terms included; an answer the cap cut says
  `truncated: true`. Drivers read at most 12 influences. The anonymous caller
  reaches both routes. The request takes one query token from the demo
  allowance, and each value read after the first takes another, so one bridge
  can spend up to 80 tokens and is refused when the allowance runs out.
  Tests: `metric-explain_security_test.ts`, `metric-explain.test.ts`.
- `GET /api/v1/book` checks its own credential. It reads the shell through the
  page service, so only guide pages Cerbos lets the caller view are listed,
  and the areas through `catalogTree`, so an area with no metric the caller
  may see is left out. `team` is filled only for a person whose roles include
  that team, through the team curation service's own read and audit; for
  anyone else it is null and no curation read runs. The answer is one `view`
  row on `book` in `audit_event`. `/book/*` serves the SPA shell like
  `/pages/*`, and the public demo may reach it; the shell holds no data.
  `GET /api/v1/book/areas/{area}` checks its own credential and answers the
  same area content as `get_page("book/areas/<area>")`, one `view` row on
  `book:areas/<area>`; an area the caller may not see answers
  `page_not_found` with the same bytes as a missing one. Its `sum` is
  `where_it_sits`, collapsed when a term is hidden.
  Its `plan_metrics` and each guide's `headline` name only metrics the
  caller's `catalogTree` holds; a hidden one is left out or null.
  Tests: `book.test.ts`, `metric-explain_security_test.ts`,
  `anonymous_security_test.ts` and `spa_security_test.ts`.
- Book and area answers carry `value`, `comparison` and `change` for the
  metrics they list (Metrics Book guides, 30 November 2026), over the
  answer's `period`: the last 90 days against the same days a year before.
  Only metrics the caller's `catalogTree` holds are listed, so a hidden
  metric is never read or named. The listed metrics are grouped by dataset
  and values date. Each group is one query service read per range, every
  metric a measure, so Cerbos decides `query` on the dataset and
  `audit_event` records each read as the query service's decision and query
  pair, linked to the answer's own request. Metric names and the date come
  from the catalog; the dates are the server's own. A read that Cerbos
  refuses, or that fails, gives its metrics null values and the answer
  stays a 200. A measure the query service masks for the caller reads null,
  never its masked text. A group the query service refuses for one masked
  measure (`masked_field_denied` or `masked_field_use`) is read again
  without the field the refusal names, or one metric at a time when it
  names none, so its visible siblings keep their values; the retries share
  the 20-group cap on reads and the demo allowance. A failed read is
  logged with its code and the request id, never a value. At most 20 groups are read per answer; past that
  the rest read null and `values_truncated` is true. Both routes refuse a
  cross-site `Sec-Fetch-Site` as the values route does. The values dates
  come from `catalogTree`'s internal `value_dates` option, which no route
  or MCP tool sets. The anonymous caller reads one group at a time and
  takes one demo query token per read; once the allowance refuses, the
  answer stops reading and the rest read null instead of a 429. The
  template's book overview reads its guide and area headlines, which span
  at most 8 datasets: 16 tokens of the default 180 a minute
  (`ANONYMOUS_LIMITS.queries`). `get_page`'s
  book and area Markdown shows the same values.
  Tests: `book.test.ts` and `metric-explain_security_test.ts`.
- A metric's formula and AQL are withheld together, as `null` with
  `definition_hidden: true`, when either names a metric, field or model the
  caller may not see (Metrics Book guides, 30 November 2026). Replacing only
  the hidden name with "another metric" would still show the arrangement,
  such as a parent less its visible siblings less another metric, that the
  tree collapse withholds, and a caller who may query the parent and the
  siblings could subtract the hidden value. The built `documentation` repeats
  the formula as its Formula section, so that section decides with them and is
  left out whenever they are withheld; its other sections are prose and keep
  the per-name replacement. Accepted residual: prose in those sections that
  states an exact equation between metrics, such as "[[a]] less [[b]]" across
  a visibility boundary, still shows its arrangement with one name replaced.
  `docs/standards/naming.md` tells authors to keep arithmetic in Formula; no
  word heuristic is used, because it would miss other phrasings and languages.
  `getMetric` applies it, so REST metric detail, MCP
  `get_metric`, `get_page`'s `metric_card`, which writes "Formula: Not visible
  to you.", and `my_metrics`, which reads its sections, all withhold the
  formula, the AQL and the Formula section. The service's `describeDataset`
  withholds a metric's AQL and the Formula section of its description by the
  same rule. Search snippets carry the summary only, never the formula or AQL.
  Tests: `tools_security_test.ts`, `catalog_security_test.ts`.
- A dbt model's `manifest.primary_key` names columns, so the lineage answer
  gives it only when the caller sees every column of it, and null otherwise.
  Test: `lineage-manifest_security_test.ts`.

- Public ecommerce demo metric documentation shows a business owner only when
  the resolved, visible metric comes from the ecommerce template and its stored
  assignment belongs to a seeded demo identity. The response contains a fixed
  sample name. A reassignment to an ordinary account keeps its name, address
  and profile out of the anonymous response.
- MCP tools use the authenticated principal. Responses carry
  `Cache-Control: no-store`. Catalog and query tools read data. The shared
  alert drafting tool returns project YAML for review. Signed-in people can
  read active user IDs and email addresses to select recipients. This paginated,
  audited directory excludes suspended accounts, impersonation and anonymous
  sessions. Named recipients are resolved against current access at evaluation. Creating or removing a
  personal alert through MCP requires the person's consent to `alerts:write`.
  A personal alert belongs to its creator and can deliver only to that person.
  A saved view belongs to its owner alone and has no MCP tool; see Saved views.
  Delivery rechecks access before releasing metric values. A shared alert can
  resolve the metric's current business owner as its recipient.
  Malformed REST or MCP arguments return `invalid_input` before service work,
  with field, value, rule and suggestion. Input echoes stop at 120 characters.
  MCP bounds nested echo work and keeps each batched call's arguments separate.
  Unexpected MCP failures return `internal` and a request id. Logs contain
  the request id and redacted query failure details, never bearer links.
  Tests: `apps/api/src/rest/authorization-matrix_security_test.ts`,
  `apps/api/src/mcp/tools_security_test.ts`, `result_security_test.ts` and
  `input-echo_security_test.ts` in that MCP directory.
- Only `api` publishes a port. TLS at the proxy with HSTS.
- Every route checks its own credential. The public-paths list names what
  is public, never what is protected, so a route added tomorrow is behind
  the gate because nobody listed it.
- The SPA's screen paths (`SPA_PATHS` in `apps/api/src/spa/spa.ts`) and
  `/assets/:name` are not public. Each needs the session and checks it
  itself with `sessionPerson`, the check `/api/v1` uses: 401 without a
  session, 403 once the database no longer admits the person.
  The gate sends a browser without a credential to
  `/sign-in?return=<path and query>`: a GET or HEAD of a screen path whose
  `Accept` lists `text/html` itself, compared exactly in any case and not at
  `q=0`. `*/*` and `text/htmlx` do not count. Every other request without one
  gets 401. A screen sends such a browser there too when its cookie is dead
  (signed out, expired, forged) and it sends no `Authorization` header.
  `/assets/:name` keeps 401, as does a GET or HEAD of a screen that asks for
  no page or sends a token. A removed person keeps 403. With a cookie, POST,
  PUT, PATCH and DELETE of a screen answer 404 with our own origin and 403
  with no origin or a foreign one, and OPTIONS answers 404. Sign-in returns
  only to the authorize path, `/device` or a screen path: visible ASCII starting with one
  `/`, which decoded once holds no `//`, backslash, `%2F%2F` or `%5C`, and
  whose path, resolved as the browser resolves it (`..`, `.`, `%2e`), is
  already the address as written and a screen path; else `/`. The build
  folder is the one `SPA_DIR` names, `/app/apps/web/dist` in the image, owned
  by root. Only files read at start are served, and only hashed names; a
  link, the build folder and `assets/` included, stops the start. The build
  writes a brotli (`.br`) and gzip (`.gz`) copy beside each script, stylesheet
  and SVG. A copy is read at start only beside the served hashed file it was
  made from and must decode to that file's bytes, or the start stops. A copy
  is never reachable by its own name: after the session check, the copy the
  request's `Accept-Encoding` allows is sent with `Content-Encoding` and
  `Vary: Accept-Encoding`, and an SVG's policy applies to every coding.
  Every other text answer of the api (JSON, NDJSON, HTML, CSV, Markdown and
  plain text, screens' `index.html` included) is compressed on the way out
  when the request accepts brotli or gzip and the answer is a success (2xx),
  unless it declares a length under 1,024 bytes; a refusal or failure is sent
  as it is (`apps/api/src/http/compression.ts`). Brotli runs at quality 4 with
  a 256 KiB window. Each piece is flushed through as it is written, so a page
  read's first line and a screen's head are never held back, and no body is
  read before it is sent. A compression side channel (BREACH) needs an answer
  that holds a secret, a token or a reader's data, beside text the attacker
  chose, fetched with the victim's credential by a request the attacker can
  start, whose size the attacker can watch. Better Auth's answers under
  `/api/auth` hold session tokens beside what a sign-in form sends, so they
  are never compressed. The session cookie is `SameSite=Lax`, so another
  site's page can still make a signed-in browser send a top-level GET
  navigation with it, to any GET route, data routes without their own
  cross-site refusal included; and a screen another site opens reads its
  filters from the address that site chose, then sends same-origin reads. So a
  browser's request with the reader's cookie is compressed only when it cannot
  have started on another site: a navigation whose `Sec-Fetch-Site` is
  `same-origin`, or `none` on GET and HEAD (the rule of `isCrossSite`,
  `apps/api/src/http/same-origin.ts`), or a request that carries
  `X-Opened-Here: 1` and is not cross-site. The web app sends that header only
  from a document whose `<html>` the api marked `data-opened-here`, which it
  does only when the screen was requested with `Sec-Fetch-Site` `none` or
  `same-origin` (`markOpenedHere`, `apps/api/src/spa/spa.ts`). A navigation
  carries no such header, and another site's script cannot send one with a
  cookie: CORS never allows credentials to it. A missed request of the app
  goes uncompressed, never the other way. The head's preloads of
  `/api/v1/me` and `/api/v1/shell` (`apps/web/index.html`) carry no
  `X-Opened-Here`, so those two answers always go uncompressed, the app's
  reuse of them included. What an unmarked document stores is
  kept out of a marked one: its shared filters carry `opened_elsewhere`, which
  a marked document does not read, and it records no early read
  (`apps/web/src/pages/shared-filters.ts`, `page-read.ts`). A residual risk
  remains: a person who reloads, signs in again or follows an in-app link
  inside a document another site opened makes a same-origin navigation to an
  address that site chose, and that one answer is compressed. Each guess then
  costs a person's action, where BREACH needs hundreds. The HTML holds no CSRF
  token or other per-session secret. A person's page HTML carries the page's
  definition, which it asks the api for in process uncompressed, and is itself
  compressed by the same rule as any other answer. A bearer credential (the CLI, MCP, a
  declared app, a render) is sent only by its own client, a request with no
  cookie or an anonymous principal holds no reader's secret, and a request
  with no `Sec-Fetch-Site`, as a client that is no browser sends, is
  compressed; every browser the SPA supports sends the header. Tests:
  `apps/api/src/http/compression_security_test.ts`,
  `apps/api/src/spa/page-inline_security_test.ts`,
  `apps/web/src/api/opened-here.test.ts`,
  `apps/web/src/pages/shared-filters.test.ts`.
  Screens are sent
  `Cache-Control: no-store`, and an SVG asset
  `default-src 'none'; sandbox`. Tests: `apps/api/src/spa/spa_security_test.ts`,
  `apps/api/src/http/public-paths_security_test.ts`,
  `apps/api/src/auth/sign-in_security_test.ts`.
- `GET /api/v1/me` and `PUT /api/v1/me/preferences` take a person's browser
  session; the GET also takes a declared app's token that holds `profile`.
  Each authenticates first, then, for a request without a bearer
  credential, refuses a sent `Sec-Fetch-Site` other than `same-origin`, then
  refuses any other principal, all before reading a body. No session,
  a dead cookie, a bad bearer beside a good cookie and a token for `/api/mcp`
  answer 401. A removed person, a service account, an API key and a person's
  `/api/v1` token answer 403. The PUT also passes the global Origin guard.
- Neither route takes an id. The row is always `principal.id`, and an unknown
  query or body key answers 400. A theme write moves `updated_at` using the
  database clock.
- `may_admin` is true when Cerbos allows any of `admin/manage_credentials`,
  `admin/revoke_connection`, `admin/read_audit` or `ops/read`, asked together
  in one Cerbos request. It only shows or hides a link and grants nothing:
  every admin route asks Cerbos again. Both preference routes record a decision
  before work and a result status after it: `ok`, `invalid_body` or an error.
  A forbidden principal records `deny/forbidden`, except a removed person's
  403 and a cross-site 403, which return before the audit log, as on admin
  routes. A Cerbos outage answers 503
  and records `deny/unavailable` when the audit log can answer, as admin actions
  do. Failure of the initial audit write prevents work. A failed result audit
  answers 503 after work may have committed, also as admin actions do. The
  shell shows a refusal, no Admin link and a disabled toggle when loading fails.
- `user.theme` is the only preference column a person can supply. The CHECK
  `user_theme_check` decides its allowed values; Postgres also refuses null and
  invalid text encoding. The route hands the value to Postgres without a
  second value validator. Refusals echo at most 120 characters and name a
  suggestion that passes. Better Auth cannot write it: `/update-user` is not
  served (`apps/api/src/auth/routes.ts`), and `theme` is not in its
  `additionalFields`, so `updateUser` drops it and `get-session` does not
  return it. `api_rw` needed no new grant. The SPA index reads the signed-in
  person's theme and writes only fixed HTML attributes from a fixed map for
  light and dark. System and unrecognised values add nothing; a failed theme
  read logs a warning and serves the unadorned page. Palette CSS follows the
  OS before scripts run when no explicit theme attribute is present. Startup
  preserves the server's choice until `/me` answers, without an inline script
  or a CSP change.
  Tests: `apps/api/src/services/preferences_security_test.ts`,
  `apps/api/src/db/grants_security_test.ts`,
  `apps/api/src/auth/auth_security_test.ts`,
  `apps/api/src/spa/theme_security_test.ts`,
  `apps/web/src/shell/theme-browser.stack.test.ts`.
- Cookies `Secure`, `HttpOnly`, `SameSite=Lax`.
- On a plain-http base URL (development) the session cookie name carries the
  port, `better-auth-<port>.session_token`, because browsers scope cookies by
  host, not port, and two local stacks would sign each other out. Over https
  it stays `__Secure-better-auth.session_token`.
- The origin check (`apps/api/src/http/origin-check.ts`) runs on every
  method but GET, HEAD and OPTIONS, a method no route knows included, before
  the gate. A sent `Origin` must be `PUBLIC_BASE_URL`'s origin exactly,
  compared as a parsed origin (scheme, host, port) with nothing left over: a
  path, a trailing slash, credentials, a second value, `null` and a lookalike
  host are refused, whether the request carries a cookie, a bearer token or
  nothing. A missing `Origin` is refused when the request carries the session
  cookie; a bearer token or an API key alone may have none, since a machine
  sends none. The token endpoint and the device-code endpoint
  (`ORIGIN_EXEMPT_PATHS`, two exact paths, never a prefix) are exempt from
  that second rule only: a missing `Origin` passes there, a sent foreign one
  is refused. The one other origin that passes is a declared app's
  (`access/apps.yml`), and only on a request without the session cookie: to
  the token or revocation endpoint with a form whose one `client_id` is an
  app that declares that origin (those endpoints answer only to the code,
  verifier or token in their form), or to `/api/v1/*` with a bearer token
  whose (unverified) `azp` is an app that declares that origin; the route
  then verifies it. To read the `client_id`, the origin check reads at most
  16 KiB of a copy of the body, only from a declared origin without the
  cookie, after the URL limit and before any route; a longer form, one with
  no `client_id` or a repeated one, and another app's or another kind of
  client's are refused with `origin_refused`, so one app's page can neither
  rotate nor end another app's grant. An API key, a page export's token, the
  CLI's token or another app's token from that origin is refused like any
  other. A declared origin with the cookie is
  refused like any other. CORS is served to the
  declared origins alone (below). Every page with a POST form is served under
  a Referrer-Policy that makes the browser send the real `Origin`
  (`same-origin` or the api's default), because `no-referrer` makes it
  `null`, which is refused. A provider that answers by form POST to a
  callback names its own origin and is refused too; none is configured.
- A declared app (`access/apps.yml`, `apps/api/src/auth/declared-apps.ts`)
  is the public OAuth client `app:<name>` that the api makes, changes and
  removes at start from the declaration; removing one deletes its consents,
  tokens and pending codes in the same transaction. A check constraint
  (migration 0121) holds its shape and refuses the prefix to every other
  client, so dynamic registration and a metadata document cannot take one.
  Authorize and token requests for it must name the `/api/v1` resource alone,
  PKCE with `S256`, a declared redirect URI exactly, and scopes within its
  declaration and the ceiling `metrics:read`, `offline_access`, `profile`;
  a repeated `client_id` is refused at both, so the guards and the provider
  read the same client, and `enforcePerClientResources` is set explicitly.
  A redirect URI or origin that parses to anything but the declared string is
  refused by `mb check` and at start, and so is plain-http loopback while
  `PUBLIC_BASE_URL` is https. The audit log and the ops routes refuse an
  app's token as they do a connector's.
  `authenticate.ts` checks on every request that the app is still declared,
  that the token is for `/api/v1` and holds no other scope, and that the
  request reads (`GET`, `HEAD`, `POST /api/v1/query`, a page read). With
  `profile` it also reads the person's own `GET /api/v1/me`
  (`viaAppWithProfile` in `services/preferences.ts`); the person's own lists
  (pins, saved items, recents, home choices) and every personal write stay
  with the person's own sign-in, a browser session or the CLI (`ownSignIn`,
  `requireSession`). The app ends its own grant at the RFC 7009 revocation
  endpoint (`apps/api/src/auth/app-revocation.ts`), which answers every
  request there itself, so the provider's own handler never runs: a client
  that is no declared app is refused with `invalid_client` (400) before its
  token is read; for an app, either of its own live tokens ends the whole
  grant through `endGrant`, audited as `revoke_connection`: a refresh token
  not rotated, or an access token verified against the issuer's published
  keys whose grant has not ended since it was issued (`connectionEnded`, as
  `authenticate.ts` checks). Its own, another client's, an expired, a rotated,
  an ended grant's and an unknown token all get the same empty 200, so the
  answer says nothing about whether a token exists, and a token kept from an
  ended grant cannot end the next one. A revocation that ends nothing, or is
  refused, writes no audit row: it names no verified actor, and a row would
  let anyone write to the audit log; the request log has it. The
  person's consent, grant, roles, row rules and masking apply as for a
  connector's token, and like one it outlives the person's session on its
  live consent, at most 30 days from the sign-in. `apps/api/src/http/cors.ts`
  serves CORS only to a declared origin, only on `/api/v1/*`, the token and
  the revocation endpoint and the authorization server metadata, only
  without the session cookie, on `/api/v1/*` only for a bearer token of an
  app that declares that origin, and at the token and revocation endpoints
  only when the form's one `client_id`, as the origin check read it, is an
  app that declares it, so one app's page cannot read what another app's
  client was given. It decides once the route has answered and reads no
  body itself. The metadata is public and the same for everyone; it gets
  CORS for any declared origin so an app's page can discover the endpoints.
  Every answer carries the exact origin, never `*`,
  `Vary: Origin`, `Authorization` and `Content-Type` as request headers, and
  never `Access-Control-Allow-Credentials`, so no browser reads an answer made
  with the cookie. A preflight from a declared origin is answered 204 with no
  credential check; any other origin gets no CORS headers.
  `declared-apps_security_test.ts` proves the audience, the scope ceiling,
  PKCE and redirects, CORS, registration and removal, `/me`, the published
  client against the real server, and that ending the connection under
  Settings or at the revocation endpoint stops both tokens and no other
  grant; the row rule test in
  `mcp/tools_security_test.ts` proves an app's token sees the person's rows.
- The cross-site refusal lives in one place, `apps/api/src/http/same-origin.ts`.
  `isCrossSite` is the rule: a sent `Sec-Fetch-Site` other than `same-origin`
  is cross-site, an empty or unknown value included. `none`, a person's own
  navigation, passes only on GET and HEAD of a read that allows it. With the
  api's origin given, a sent `Origin` other than it, compared as the exact
  string, is cross-site too. A request with neither header is no browser and
  passes. The rule guards the session cookie, so a data route applies it only
  to a request without a bearer credential (`bearerCredential`): such a
  request is decided by its token alone, never by the cookie, and another
  site's page cannot make a browser send a token it does not hold. A declared
  app's page sends `cross-site` or `same-site` with its own token on every
  fetch, so the rule would refuse it otherwise. An empty `Authorization`
  header is no bearer, since a closed instance reads the cookie then. The
  `sameOrigin` middleware applies the rule after the route's credential and
  answers with the route's own 403. The query, values, explain, book, report
  preview and ops routes mount it; `cookieCrossSiteRefusal` in
  `apps/api/src/app.ts` applies the same rule without navigation or Origin
  for the admin, curation, preference and personal routes, whose writes pass
  the global origin check, and `crossSiteRefusal` applies it to every
  request of the sign-in, password, consent and device forms. Test:
  `apps/api/src/http/same-origin_security_test.ts`.
- A strict CSP and the browser's headers on every response, errors and 404s
  included, from the first middleware (`apps/api/src/http/security-headers.ts`):
  `default-src 'self'`, scripts from self only, `frame-ancestors 'none'`,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and
  `Referrer-Policy: strict-origin-when-cross-origin`. The api's policy is
  always sent first and a route's own after it, so a browser enforces both
  and a route can only tighten (a comma, a second header or a wide-open
  script rule does not relax ours). A route's Referrer-Policy stays only if
  it is `no-referrer`, `same-origin`, `strict-origin` or
  `strict-origin-when-cross-origin`. Only an authenticated 200 at the decoded
  `/report-frame` path replaces this policy, with the policy recorded in
  `docs/decisions/reports.md` and `X-Frame-Options: SAMEORIGIN`. Its body is
  constant and `no-store`; its 401 and 403 keep the api's policy. The SPA's
  policy stays strict. The host mounts anfra's opaque `srcdoc` frame in this
  nested document, with exactly `sandbox="allow-scripts"`, no added origins
  and no copied credential. Provisioned datasets come from the viewer's
  authorized catalog. Queries and exports cross the bridge through the query
  service, Cerbos and audit. A refused query crosses back as a `DataAppError`
  with a status-derived code, the status and the api's message; the refusal's
  field, value, rule and suggestion stay in the host. A report names its download, and the host forces
  the name to a clean `.csv`. Structured filters, conditions, sorts and date
  drills are shape-checked and included in `aql_hash`. Filtered queries have
  no rerun link that could omit their filters. `mb check` requires valid
  SHA-256, SHA-384 or SHA-512 integrity tokens on external script tags in a
  report's markup. Inline module `<script type="module">import "U"</script>`,
  dynamic `import(U)`, `createElement`, `document.write` and `importmap` forms
  are not covered.
  Custom page blocks at levels 2 and 3 use this same frame boundary, policy
  and credential-free provision. Their scripts and SHA-256 hashes enter an
  answer only after page, block and dataset filtering. Level 2 receives the
  declared query's rows and column metadata. Level 3 declares datasets, checked
  again by the host bridge before query, suggestion or export calls. Every
  data read still reaches the query service, Cerbos and audit. The one new
  crossing is `block.action`: the host checks the action against the visible
  page's declared actions and requires the host page's transient user activation
  (`navigator.userActivation.isActive`). A call at load receives a refusal
  without posting. A click anywhere on the host page counts as activation,
  including a click inside the child frame. The host permits one action call
  until that activation clears. Pending calls and further calls within the same
  activation receive the same refusal, even after the first call finishes.
  The host posts to the existing authenticated actions endpoint, which decides
  and audits as usual. The frame never gets a
  credential or an open connect-src. Page previews admit only the existing
  constant bearer-authenticated preview frame, and no action POST.
  Block builds refuse links and non-JavaScript entries, cap each script at
  256 KiB and stage only used scripts. External script tags reuse the report
  integrity check; URL module imports are refused. Dynamic script construction
  has the report check's existing residual risk and still requires code review.
  The host writes the project's look into a custom block's document: font
  `<link>`s to the pinned fontsource stylesheets with their SHA-384 integrity,
  and one `<style>` of `--mb-` tokens from brand.json's `kit`. `look.ts` holds
  every name, value and link to one rule before writing it (no `<`, `>`, braces,
  `;`, `@`, backslash, comment or unpaired quote or parenthesis, a function only
  from a short list, `var()` only of another `--mb-` token), and a kit it
  refuses fails that block alone. A project's own font file reaches the
  frame as one `@font-face` whose family is a quoted checked family name,
  whose address is a checked file name under the root-relative
  `/brand/fonts/` (no host, query, traversal or encoded form), and whose
  weight and style are a hundred step and `normal` or `italic`; at most 16.
  The `/report-frame` policy's `font-src` already names that folder at
  `PUBLIC_BASE_URL`. After the look it writes the kit block, the
  core's static `kit.css` bundled into the SPA, in a `<style>` of its own:
  `look.ts` refuses it if it holds `<`, a backslash, `url(`, `src(`, an image
  function, `expression(` or an at-rule but `@media`, `@keyframes`,
  `@supports` and `@container`. The sandbox, the opaque origin and the
  `/report-frame` policy do not change.
  The `export` permission and `exporter` role change nothing today: CSV
  reads ask `query`, and every query offers a CSV. A merged report or
  compromised library still holds its rows: CDN script requests and WebRTC
  STUN remain ways out, as the report-frame probe records. Report authors and pinned libraries remain
  trusted with those rows. Tests: `report-frame_security_test.ts`,
  `reports_security_test.ts`, `frame_security_test.tsx`.
- A 1 MiB body limit (`apps/api/src/http/body-limit.ts`) counted on the bytes
  that arrive, so a chunked body and a `Content-Length` that understates the
  body get 413 `body_too_large` at the first byte over, before any route
  reads it; a `Content-Length` over the limit is refused unread.
- Rate limits per address on sign-in, token and device routes, Better Auth's,
  counted in the `rate_limit` table (below, B2) and answered 429
  `rate_limited` with `Retry-After` in whole seconds. The address comes only
  from `TRUSTED_PROXIES` (none named: no forwarded header is believed; in
  production the api refuses to start without `TRUSTED_PROXIES`), and
  an IPv6 address counts as its /64. Keep the CIDRs limited to the reverse
  proxy: a wide internal range would also trust jobs and its renderer.
  Better Auth's public metadata
  (`/.well-known/**`) and key set (`/jwks`) are not counted: anyone may fetch
  them, and neither metadata nor key reads write a count. Anonymous preview
  GET and HEAD refusals, including junk tokens and cookies, do write audit rows.
  The anonymous count pool bounds them to 60 per trusted address and 300 across
  all addresses per rolling minute. Only a verified caller leaves that bucket.
  Those refusals are not data requests under rule 5. The metadata and key reads
  stay read-only because the one signing key is made at start,
  before the api listens (`apps/api/src/http/signing-key.ts`, under an
  advisory lock so two instances starting together make one), and the
  database refuses a second key with no expiry (`jwks_one_live_key`, a
  partial unique index). Better Auth makes a key when it reads an empty key
  set, which anyone could trigger on a fresh install, once per request. The
  index sees only keys with no expiry, while Better Auth also counts a key
  with a future expiry as live, so it holds only because this config makes
  keys that never expire: setting `jwks.rotationInterval` would quietly bypass
  it, and a test fails if the key made at start has an expiry. The migration
  that adds the index refuses to run over a database that already holds more
  than one such key and says to start again from an empty one (`db:test:down`,
  `mb dev reset`); it retires nothing. Key rotation, when added, replaces that
  index (the plan owed in `docs/decisions/auth.md`). Queries are limited per
  principal in the service layer (`query_rate`). A goals read and a page
  read pay by batch, not by query: `openPrepaidRead` in `services/query.ts`
  takes the opening token and returns a receipt that `queryDataset` honours
  only for the principal it was minted for, kept in a module-private WeakMap,
  so a forged receipt pays its own token; `payPrepaidBatch` draws one more
  token for each batch after the first. Two services open them, each under
  its own cap on queries: `services/goals.ts`, at most 120 queries a read
  (`MAX_GOAL_QUERIES`), a batch per dataset and date, and
  `services/page-read.ts`, at most 40 (`MAX_PAGE_QUERIES`), a batch per
  dataset, and for a browser session's read it also runs an alerts block's
  value queries on its receipt (`AlertRead.query`). So a signed-in principal
  pays one limiter token for each distinct dataset a page read queries. A person reading through a browser session
  (`via: "browser"` with a session credential, an impersonated read included,
  counted for the person it reads as) draws on their own `browser_read`
  bucket instead, 240 a minute (`BROWSER_READ_RATE_LIMIT`): a page read takes
  one token whatever its datasets, and a goals read pays by batch there as
  it would in the `query` bucket. So clicking quickly through pages with the
  next page prefetched is never refused, while the `query` bucket stays at 60 for
  their ad hoc queries, search and `GET /api/v1/alerts`; an alerts block's
  value queries inside a read ride on its token. Each read is still held to
  its own query caps, and every query in it decided by Cerbos and audited. An API key,
  an OAuth token (MCP, `mb`) and a service account pay the `query` bucket by
  batch as before; an anonymous visitor is bounded by admission. A page read takes its opening token while it
  decides and plans the page, and runs nothing until the token clears; a read
  refused while planning has still paid it, a hidden page and a missing one
  alike, and answers with planning's own refusal. The delete of windows
  older than a day runs off the request, once a minute at most per instance,
  and changes no count of the current window. An anonymous caller's limiter
  tokens are taken by admission instead. No route or MCP tool imports them, and
  `goals_security_test.ts` fails if any other file mentions them. Every query
  of either read still gets its Cerbos decision, row rules, masking and
  `audit_event`.
- People: sign-in through Google, Microsoft or a generic OIDC provider; a
  person without a current database grant is refused at the
  callback, before an account exists. Which options exist is the project's
  reviewed `stack.yml` `sign_in.providers`, not which client secrets happen to
  be present: the api refuses to start when a declared option lacks its
  client or a client is set for an undeclared one, an undeclared option's
  client names are never passed by `mb build` and are refused where stored by
  `mb secrets check` (and `mb check` under sops), and the page shows the declared options in their order
  (`docs/decisions/auth.md`, "The project declares its sign-in options").
  A project without the block keeps 0.1.0's behaviour, every option whose
  client is set, and the api warns at start. The OIDC button's label is
  plain text of at most 40 characters, with no control, zero-width, line
  separator or direction character in the Basic Multilingual Plane, and the
  page escapes it. Tag characters (U+E0000 to U+E007F) are not refused: one
  pattern cannot name them for both Python and JavaScript, and the label comes
  from a reviewed file and decides nothing. The dev sign-in exists only when
  `NODE_ENV` is `development` or `test`, `ALLOW_DEV_SIGN_IN=1` and
  `PUBLIC_BASE_URL` is on a loopback host, each lock tested shut on its own.
  The sign-in page offers its form and prefills a provider: dev assignment address only while that route exists, and
  `POST /sign-in` passes the form to the route only then, so with the locks
  shut it answers 404, signs nobody in and never asks Better Auth, whose rate
  limiter would write a row for the path.
- Password sign-in exists only when `stack.yml`'s `sign_in.providers` names
  `password` (`docs/decisions/password_sign_in.md`). Off, `/set-password` and
  the password form answer 404, and the plugin is not registered. Better
  Auth's `emailAndPassword` stays disabled either way, so its sign-up, reset
  and change-password routes do not exist, and the plugin's own routes are
  not served from outside: only the `/sign-in` and `/set-password` forms
  reach them in process, after the cross-site check. Nobody signs up. An
  admin issues a link with `mb access password-link` (`POST
/api/v1/admin/access/password-links`): a live original person session,
  access:write for the CLI, Cerbos `manage_access`, the access lock, and an
  active assignment or pending invitation for provider `password` naming the
  address; the database refuses an address that signs in another way. The
  token is 32 random bytes, kept as its SHA-256 digest, lives 24 hours (a
  CHECK refuses longer), works once, and a newer link revokes the address's
  unused ones. It travels in the link's query string: the request log keeps
  the route pattern, the page sends `Referrer-Policy: same-origin`,
  `Cache-Control: no-store` and `X-Frame-Options: DENY` under the sign-in
  page's CSP with `form-action 'self'` added, and showing the form spends
  nothing. Every api page's policy, sign-in and consent included, sets
  `base-uri 'none'`. The sign-in and consent pages cannot take
  `form-action`: their answers redirect to a provider or to an OAuth client's
  redirect URI, which browsers check against it. Setting a password, in
  one transaction under the access lock, makes and admits the person on
  first use, replaces the hash, and ends every session and OAuth grant the
  person held. A new password is 12 to 128 characters, typed twice, not the
  address, not on a built-in list of common ones. Sign-in answers 401 with
  one sentence, "Email or password is wrong.", for an unknown address and a
  wrong password, and an unknown address pays one scrypt hash too. Attempts
  are counted per client address (Better Auth's limiter, 5 a minute on each
  of the two routes) and in `rate_limit`, each count 5 free, then a backoff
  from one minute doubling to 15 that a refused attempt never lengthens: per
  address from every client without a known device (the right password
  refused too), and per address and client network (an IPv4 address, an IPv6
  /64) ahead of it; a refusal spends neither. A known device, a browser that
  signed in with the address or set its password in the last 30 days, holds
  an HttpOnly, SameSite=Lax cookie on `/sign-in` (Secure and `__Secure-` over
  https) of entries each an HMAC under a key derived from `AUTH_SECRET` over
  the address's digest, an issue time and a nonce, naming no address; it is
  counted per device from any network instead. The api reads every value of
  the cookie's name, of at most 512 characters and five entries each, with
  no count of values as a bound, Node's 16 KiB default header limit (not
  raised) bounding the work (the in-process test of a near-16 KiB Cookie header does not pass through Node's HTTP parser, so the parser's own limit is documented, not tested), and accepts a valid entry from any, so a
  sibling subdomain's cookies of the same name sent first, however many,
  cannot hide the device; the renewed cookie carries only well-formed,
  unexpired entries, those of the value holding the address's valid entry
  first. Every plugin key in `rate_limit` is an HMAC
  under another key derived from `AUTH_SECRET`, both by HKDF-SHA256 with
  their own labels, so backups hold no address, digest or network of it. A
  success without a known device clears the address's count, so a guesser on
  a fresh network then gets five more; each stolen device cookie adds one
  device's count. Residuals: rotating `AUTH_SECRET` resets every count and
  cookie; a browser that keeps no cookies, such as a private window, needs a
  new link for each sign-in while guessing goes on; a hostile sibling
  subdomain can still evict the cookie by flooding the cookie jar, and on an
  address's first sign-in on a browser its entries sent first can push other
  addresses' entries off the renewed cookie; and
  `audit_event` with Better Auth's per-client `rate_limit` rows can tie an IP
  address to an email address in a backup. A password person's
  facts are `emailVerifiedAtSignIn: true`, `domainVerified: false`,
  `groups: []`, so only email rules match. Every sign-in, refusal, link and password set is
  in `audit_event`, never the token, the password or the hash. Tests:
  `password_security_test.ts`, `cli-access_security_test.ts`,
  `sign-in-declaration_security_test.ts`.
- Data requests: `describeDataset` and `queryDataset` count against one
  per-principal limit of 60 a minute (a browser session's page and goals
  reads draw on `browser_read` instead, above), kept in the `query_rate` table so
  every api instance counts the same ones. The count comes before the
  decision, so probing for hidden datasets is limited too. A limiter that
  cannot count refuses the request (503) and says so in the log.
- MCP clients: PKCE S256 only; `resource` required and bound into `aud`;
  one-hour JWT access tokens; refresh tokens that rotate, reuse revoking the
  grant. The consent screen names the person, the client and the host the
  code goes to, and refuses to be framed. Dynamic registration grants
  nothing until a person presses Allow. Every grant a person gives an MCP
  client carries `offline_access`, shown on the consent screen, so a
  connector, including one holding `alerts:write` or `questions:write`,
  refreshes for at most 30 days from the sign-in that connected it (the
  refresh token's `auth_time`), independent of the browser session that
  approved it. It ends then, or at a revoke, Sign out everywhere, a password
  reset, a disabled client or a removed rule; `requireLiveGrant` and admit
  decide each refresh and `credentialPrincipal` each request. What this
  accepts: a stolen refresh token is good for up to 30 days rather than one,
  until a rotation reuse revokes the grant or someone revokes it; a person
  offboarded at the IdP keeps a connector up to 30 days unless removed in
  People; and someone holding a person's browser session for a moment can
  approve a client of their own that outlives the person signing out, which
  only Sign out everywhere, a revoke or a password reset ends (Better Auth's
  `revoke-sessions` routes end browser sessions only). An admin's suspend
  deletes refresh tokens, but an access token from before it works again for
  the rest of its hour if the person is unsuspended within it. The CLI's
  refresh tokens still end with the approving session. Writes the database
  checks (`record_apply`, `alert_follow_up_explain`, `team_alert_apply`,
  `team_alert_mute_apply`) take a connector's live grant in place of a
  session (`connector_grant_live`, migration 0118): a consent, an unrevoked
  refresh token of that person and client from a sign-in under 30 days old
  and not from an impersonation, an enabled client and a person not
  suspended. `api_rw` can read those rows, as it can read sessions, so this
  is as strong as the session check and no stronger; the token's issue time
  against a revocation is checked by the api. `mb-cli` and service accounts
  are never a grant: the CLI and the browser write only on a live session.
  A grant counts over MCP only. Its impersonation exclusion reads the refresh
  token's session, which Postgres sets null when that session is deleted; it
  relies on the impersonation guard refusing consent and token requests, and
  is defence in depth. A connector's write audit names its client and
  request id, not the sign-in behind it.
  Proved by `apps/api/src/db/connector-grant_security_test.ts` and
  `apps/api/src/services/connector-writes_security_test.ts`.
- The CLI: the device flow (RFC 8628) through the public client `mb-cli`,
  made at start, public and native, linked to `/api/v1` only. A CHECK
  constraint lets no other client hold the device grant. The public
  `POST /api/auth/device/code` takes `mb-cli` and `/api/v1` only, refuses a
  code bound to a person by request, allows an address 5 codes a minute,
  stores each device code as a SHA-256 digest with the address it came from,
  and never returns a link that carries the code. Codes live 10 minutes;
  the token endpoint answers a poll inside 5 s with `slow_down` and allows
  an address 60 device polls a minute (20 for the other grants). The 5 s
  interval is fixed in code. Only the CLI test stack injects 1 s through
  `devicePollInterval`; `device_security_test` fails if a production module
  or compose file names it, or if `main.ts` or `schema-config.ts` passes
  `createAuth` a spread that could carry it.
- The `/device` page is public so a person without a session can be sent to
  sign in and back, with no code in the address; each handler reads the
  session first. The person types the code: the page never reads one from
  its address, and refuses a post whose Origin is not its own. The first
  person to type a code claims it, and to anyone else it reads like a wrong
  code. An address gets 5 lookups a code's life. The page names the client,
  the scopes, the resource and the address the request came from, warns
  when that address is not the approver's (RFC 8628 5.4), and refuses to be
  framed.
- The shipped CLI selects an origin before credentials: leaf `--url`, then
  `MB_URL`, then the saved active origin. Credential precedence is `MB_API_KEY`,
  then `MB_CLIENT_ID` with `MB_PRIVATE_KEY_FILE`, then that origin's device login.
  Invalid higher sources refuse without fallback. Environment credentials require
  `MB_URL` and must match the selected normalized origin before any request or
  private-key read (`remote/config.py`, `remote/authentication.py`).
- CLI device access and refresh tokens stay outside projects and git at the fixed
  `~/.config/mb/credentials.json`, mode 0600 in a 0700 directory. Directory and
  descriptor ownership/no-follow checks refuse symlinks and other owners; wide
  mb directories are tightened and reported on writes; unsafe reads refuse.
  Credential, lock and temporary
  files are 0600 regardless of umask. One stable flock waits at most 10 seconds
  across mutation/refresh; exclusive temporary writes, fsync and atomic replacement
  prevent torn updates. Origins never share tokens (`remote/store.py`,
  `remote/private_dir.py`). A crash can leave a private temporary file.
- The device reply must name exactly the selected origin's bare `/device` URL,
  a user code matching `[A-Z0-9-]{4,16}`, and a lifetime at most 1,800 seconds.
  `--web` opens only that URL with detached standard streams, never a terminal
  browser; Linux requires a graphical display. The opener wait is at most five
  seconds. Poll budgets shorten timeouts to the remaining approval window and
  late replies store nothing. An interrupted login reports `auth.interrupted`.
  Logout removes local state only: copied tokens remain valid until the server
  connection is revoked or approving session ends (`remote/device.py`).
- Caller-local private files and the device store are the CLI's two exceptions
  to environment-only secret delivery; the device store is also the spec's
  token-at-rest exception. `MB_PRIVATE_KEY_FILE` explicitly names an absolute
  external private JWK, regular and owned by this user, mode 0400/0600, at most
  64 KiB, with no symlink components and descriptor checks. Ed25519 and P-256
  work; only public JWKs are uploaded. Assertions bind `iss`/`sub` to the client
  id, `aud` to the exact token endpoint, expire after 60 seconds and carry a fresh
  UUID `jti`; the requested API resource is separately `/api/v1`
  (`remote/key_material.py`, `remote/authentication.py`). Server credential
  storage rules are unchanged, including the separate session decision in
  `docs/decisions/auth.md`.
- Keygen saves and fsyncs an exclusive external 0600 private JWK before uploading
  the public half through person-admin authorization. Its default directory is
  `~/.config/mb/keys/<origin hash>/`. HTTP and disk are not transactional: a lost
  reply retains the private file and reports uncertainty. API-key create saves
  one-time material only to a new external 0600 file under a caller-owned 0700
  directory, never output, credentials.json or a journal. It validates the
  returned key/expiry before writing and checks the reservation's device/inode
  before writes or cleanup. Failed persistence attempts one compensating revoke
  without refreshing; an uncertain revoke retains a nonempty partial file.
  Ambiguous HTTP/disk outcomes require inspection and explicit leftover revocation,
  never automatic mutation retries (`remote/service_account_keys.py`,
  `remote/service_account_api_keys.py`).
- Development monitoring is a local exception to external credential storage.
  `dev/monitoring.py` uses only the checkout-derived Stack origin, pins verified
  IPv4 loopback addresses, verifies the exact checkout Compose api:3000
  publication under the bootstrap lock before HTTP, and signs in through the
  existing dev route with both auth locks. The existing dev admin assignment and monitoring declaration
  must remain present, with only the monitoring role on that account;
  bootstrap never edits access files or policies.
  Fixed admin endpoints issue one monitoring key; every reuse requires a real
  authorized metrics scrape. Only a definite 401 permits replacement.
  Private, owner-checked 0600 files under the ignored 0700
  `.metrics_book/state/dev/monitoring/` directory use no-follow descriptors,
  a five-second bounded flock, fsync and atomic replacement. Crash write files
  are unlinked under that lock before bootstrap. A durable pending marker prevents
  automatic retries after uncertain issuance, persistence or a failed first
  scrape. Admin recovery lists IDs with GET /api/v1/admin/connections and
  revokes each through the existing service-account API-key DELETE route.
  Every acquired bootstrap admin session is signed out before returning.
  `monitoring.env` holds MONITORING_API_KEY for VictoriaMetrics and a synthetic
  GATUS_TOKEN for jobs and Gatus through existing explicit Compose mappings.
  No provider, real HOME, Executor capture, output or exception receives a value.
  Local HTTP ignores proxies, follows no redirects and bounds replies to 1 MiB
  and exchanges to five seconds. The monitoring role permits only the metrics
  resource, not other ops reads or writes. Agent configs deny dev/*.env and the
  dev/monitoring subtree, including monitoring.env and passwords.env, while
  leaving semantic builds available.
  A same-named Compose project from another folder on the same daemon passes
  this check, giving no new access to an actor who can already read the 0600
  file; a short window remains between the check and each request. Compose
  describes the daemon host on Colima, Lima or a remote DOCKER_HOST, so this
  flow requires a local daemon and refuses non-Unix DOCKER_HOST transports.
  This flow does not provision production.
- `mb dev run` reaches the runner only through the checkout's dev Compose stack
  and `mbr request`. It accepts only a local Unix socket, resolved from
  DOCKER_HOST and the selected context, pins that socket for every Compose call,
  and refuses anything else without echoing it. No production route or credential.
- On every plain `mb dev up` with a declared report_preview account, preview
  bootstrap uses one dev admin session and signs it out before returning.
  No dev admin rule means no sign-in attempt. Refusal disables previews with
  its code and an actionable suggestion: remove an invalid key file, inspect
  the API for enrollment errors, or revoke an orphan only at the live-key cap;
  explicit monitoring still refuses.
  The public key is enrolled only under sa:report_preview. A forged local key
  file gives someone who can already write that file a dev key with the roles
  the project declares for `sa:report_preview`, viewer in the template.
  The private half is saved before enrollment in report_preview.env under
  `.metrics_book/state/dev/monitoring/`, with the shared private file checks,
  lock, fsync and atomic replacement. Only jobs reads this canonical dotenv
  file, after live checks pass. Every other start overrides the file path with
  /dev/null, including an ambient MB_DEV_PREVIEW_ENV_FILE.
  The key is in the jobs container's environment: docker inspect and docker
  compose config expose it. Only agent rules prevent those reads.
  Each start lists public credential IDs. A lost reply reuses the saved key;
  a fresh database enrolls it again. An expired or revoked key gets a new pair.
  Lost files can leave orphan keys. The two-live-key cap disables previews
  until an admin revokes an orphan through the named DELETE route.
  Production uses the existing jobs-only optional core secret provider path,
  never the dev file or bootstrap.
- CLI tokens carry the approving session as `sid` (a CHECK constraint
  refuses an approval without one), so the resource check and the refresh
  grant end them with that session.
- Service accounts, by API key (`mb_sk_` and 32 random bytes), for scripts that
  cannot sign a JWT:
  - Storage. `service_account_api_key` holds the SHA-256 digest, as 64 hex
    characters, and never the key, which appears once, in the answer that makes
    it. A CHECK constraint refuses `expires_at` later than 90 days after
    `created_at`, and the handler cannot bypass it. A declaration's
    `max_key_age_days` can only shorten that, and it is read again on every
    request. `api_rw` holds select, insert of `id`, `account`, `slot`,
    `key_digest`, `created_by` and `expires_at` only, and update of `revoked_at`
    and `last_used_at` alone, never delete. `created_at` is therefore always the
    database's clock: a caller that bypasses the handler cannot back- or
    forward-date a key to slip past the 90-day check or `max_key_age_days`
    (an insert naming it is refused with 42501). A trigger refuses a revoked
    key's `revoked_at` changing back.
  - Two live keys at most per account, for rotation: a partial unique index over
    two slots, as for key pairs. A third is refused with `too_many_live_keys`
    and the way out. A key past its expiry counts until it is revoked.
  - Who manages them. Only a person with `admin` `manage_credentials` through
    Cerbos makes or revokes a key. CLI credential routes, including connection
    listing and revocation, require a fixed `mb-cli` person's `access:write`
    grant lasting at most one hour. Browser sessions keep their existing checks.
    A read login is refused with `access.scope_required`, audited before work.
    A service account holding `admin` gets the
    same 403, audited. Both routes write a decision row naming the key id before
    they act and a result row after, refuse a request from another site, and
    never write the key or anything typed in the path.
  - Accounts allowed keys. The sync keeps `service_account` in step with the
    declarations. An insert is refused by a trigger (taking a share lock against
    the sync) when its account is not allowed API keys, so a handler that skips
    its check, or an api still serving old declarations in a deploy, cannot add
    one. The sync revokes the keys of every account no longer declaring
    `api_key` in its one transaction, in two steps: first it disables the
    account, which waits for the share lock of any key insert in flight, and
    then, in a statement of its own, it revokes the keys, so it sees what that
    insert committed. (One statement could not: it reads its snapshot before the
    wait.) A key also only counts if it was made after the account last became
    allowed (`enabled_at`), which the database sets (a trigger, when
    `api_keys_allowed` goes from false to true; `api_rw` cannot write it) and
    which is only a backstop: declaring the name again brings no old key back,
    even one that slipped past the revoke.
  - The request. `Authorization: Bearer mb_sk_...` is read at `/api/v1` only; at
    `/api/mcp` it is an unreadable token and gets the 401 any bad token gets.
    The key is found by its digest and the digests compared in constant time. The
    lookup, the stamp and both counters run on the limiter's pool, whose every
    statement has a deadline, never the api's main pool: keys arrive from the
    internet before anyone is known. A key that is unknown, malformed, expired,
    revoked, of an account no longer declaring `api_key`, past
    `max_key_age_days`, or from outside `source_cidrs` (the same address rule as
    for key pairs) gets one 401 with one body, and counts one failure against
    its address. The failures are kept in `query_rate` under
    `mb_sk_failures:<bucket>`, across every instance, at 600 a minute. The
    bucket is an IPv4 address as it is and an IPv6 address as its /64, so one
    host with a /64 gets one count and not 2^64 (an IPv4-mapped IPv6 address is
    the IPv4 address it spells). They are peeked (read, not counted) before the
    lookup: a bucket at the limit gets
    429 with `Retry-After` and the key is not looked up, so the database is
    never asked about more than 600 failing keys a minute from one bucket. The
    429 names the address and says nothing of the key, and is the same for a key
    that is valid and one that never existed, so an operator sees a limit and
    not a "bad key", and an attacker learns nothing about any key. A valid key
    is never counted against its address. An address that cannot be resolved
    shares one count. There is no ceiling across all addresses, on purpose: it
    would let anyone with many addresses lock every API key out, which costs
    more than the load it saves. The residual risk is a flood from many
    networks, which loads the limiter's pool (its statements have a deadline,
    and it is not the api's main pool) and nothing else. The sweep of counts a
    day old uses an index on `query_rate (window_start)`, so it does not scan
    the table. A valid key is counted under `api_key:<id>`, 120 requests
    a minute, across every instance; over it the answer is 429 with
    `Retry-After`. `last_used_at` is stamped at most once a
    minute. The roles come from the declaration at each request, and the audit
    `client_id` of its requests is `api_key:<id>`.
- Service accounts, by key pair (`sa:<name>` clients, made from
  `access/service_accounts.yml` by the sync `main.ts` runs before it serves):
  - Authentication method and key types. The token endpoint takes
    `private_key_jwt` and the `client_credentials` grant for these clients and
    nothing else. A CHECK constraint (`oauth_client_service_account_check`)
    lets no other client hold the grant or the method, and refuses a client
    secret, a stored `jwks` and a `jwks_uri`, which Better Auth would fetch
    past the guarded fetcher. A key is a public JWK, EC P-256 or Ed25519: a
    private member, a key set, RSA and any other curve are refused, in words
    that say how to make a valid key, and again by a CHECK constraint.
  - The key lifecycle. Keys live in `service_account_key`. A partial unique
    index over two slots holds at most two live keys per account, for
    rotation. A kid is never reused, revoked or not. `api_rw` holds select,
    insert of `client_id`, `kid`, `slot`, `public_jwk` and `created_by` only
    (`created_at` is the database's clock, and an insert naming it is refused
    with 42501), and update of `revoked_at` and `last_used_at` alone, and a trigger refuses a
    revoked key's `revoked_at` changing back. A key older than the declaration's
    `max_key_age_days` signs nothing. Only a person with `admin`
    `manage_credentials` through Cerbos adds or revokes a key. CLI calls require
    the same one-hour `access:write` grant as API-key and connection management;
    a read login cannot upload or revoke keys. A service
    account never does, its own keys included, whatever roles it holds (rule
    14). Both routes write a decision row, naming the kid, before they act and
    a result row after, and refuse a request from another site. Removing an
    account from git disables its client and revokes its live keys in one
    transaction at the next start, in two steps (the client first, which waits
    for a key insert in flight; the keys next, in a statement that sees it), so
    declaring the name again starts with no keys and no old token works. A key
    insert is refused by a trigger when the client is disabled, under a share
    lock, so an api still serving the old declarations during a rolling deploy
    cannot add a live key to an account the new one removed, and cannot slip
    one past the revoke.
  - The assertion rules. A client assertion carries one `aud` that is a
    string and exactly the token endpoint (not the issuer, not a list), a
    `kid` of a live key, a `jti` used once (a row in Postgres, kept ten
    minutes past its expiry, so every api instance refuses a replay), an `exp`
    at most 300 s ahead, and a signature of the key's own algorithm: `none`,
    HS256 and a mismatched `alg` are refused. Every failure answers one
    400 `invalid_client` with the same body (RFC 6749 5.2), so a refusal does
    not say which check failed. The keys Better Auth verifies against are read
    from `service_account_key` for each lookup, never copied to the client row.
  - The tokens. 10 minutes, no refresh token, `aud` exactly `<PUBLIC_BASE_URL>/api/v1`
    or `/api/mcp`, and the claim `sa_kid` naming the key that signed for them.
  - A service account may request `metrics:read session:role:<role>` at its
    token exchange. The live declaration is the scope ceiling. More than one
    role scope is refused with `invalid_scope`. Repeating the `scope` form
    parameter is refused with `invalid_request`, including a second value that
    would silently drop the narrowing. Content-Type matching ignores case.
    Scope aliases such as `Scope` or `scope[]`, and any scope in the query,
    are refused rather than silently issuing an unnarrowed token. The signed `sa_role` claim
    narrows the principal sent to Cerbos to exactly that role; every request
    checks it remains declared, otherwise 401. Tokens without that scope and
    API keys retain their existing roles. No role definition changes here.
  - The checks at every request. `authenticate` re-reads the declaration (a
    removed one, or one that no longer allows key pairs, refuses the token),
    checks that the `sa_kid` key is still live (a revoke, or the key passing
    its age, stops the token on its next request, not up to 10 minutes later),
    takes the roles and attributes from the declaration, and holds the client
    to `source_cidrs`. The address is the one `TRUSTED_PROXIES` yields, kept
    whole for IPv6, and never a stand-in: with none readable the request is
    refused. A range wider than /8 (IPv4) or /16 (IPv6), and any IPv4-mapped
    IPv6 range (`::ffff:`, which is IPv4 spelled in IPv6), is refused when the
    project is read, by `mb check` (`project_files`) and by the api alike, with
    "covers too much of the internet; name the networks your caller uses". So
    is `source_cidrs` with no `TRUSTED_PROXIES`.
  - Tokens with no `sid`. A token with no session is accepted only when its
    client is a service account (`sa:<name>`, `sub` equal to `azp`, no `sid`,
    at most 10 minutes). A person's, MCP's or the CLI's token with no `sid` is
    refused, and so is a service account's with one.
  - The metadata. The authorization server advertises `none` and
    `private_key_jwt` as token endpoint authentication methods and
    `client_credentials` among its grants, and nothing else new; dynamic
    registration still takes public clients only, and refuses the grant and
    any key.

- People, access tests and own connections. The people and service-account
  reads and address-only access test require an admin person through Cerbos
  `read_audit`; service accounts are refused before lookup. Sign-in events
  contain addresses, matched assignment indexes, roles and whether the provider
  verified the claimed address, including access refusals. The people list
  exposes that `verified` evidence; legacy events without it show null.
  An unverified denial is a claim, not proof of who owns that address. Only admin people can read their addresses. The daily retention
  job replaces denied person sign-in addresses older than 90 days when no
  user row owns the address. Each row receives an independent random 64-hex
  token in the legacy `sha256:` format. It contains no address-derived
  information: the old address cannot be recovered from the token or linked
  to a later sign-up. Re-running leaves these tokens unchanged. Its SECURITY DEFINER function gives `jobs_rw` EXECUTE
  only, a fixed search path and no caller-chosen SQL. Direct audit updates
  remain forbidden to jobs and audit writers. Counts and other fields survive;
  the people list hides anonymized events. Existing users retain their history.
  This step commits separately from query and plan retention, so its failure
  cannot roll back their completed cleanup. Backups use the expiry described
  in [B10](#b10-the-vm); stopped backups or failed cleanup do not guarantee a
  30-day maximum, so an older backup may still contain the address.
  Refused free-address renames and excess-group attempts are audited too.
  Better Auth's `account_not_linked` refusal happens before our sign-in hooks
  and is not recorded as our admission decision.
  A capitalized non-ASCII address such as `Élise@`, `Åse@` or `Ørn@` loses
  verification before Better Auth lowercases it. First sign-in answers
  `access_denied` or `email_not_verified`, even with a lowercase assignment.
  Ask the identity-provider administrator to return the canonical, verified
  lowercase address, then test that address. Do not work around this by adding
  an assignment for a folded alias: Kelvin and Angstrom signs can fold onto
  another address too. The tester explains that these claims cannot be verified.
  The tester records no tested address and counts 20 requests per admin per
  rolling minute in Postgres. It reports provider, verification and group
  requirements rather than claiming an address proves identity.
  Own-connection routes require a person browser session and audit, without
  a project policy dependency. Their SQL scopes rows before the cap and in the
  revoke statement, so another person's id has the
  same 404 as a missing one. Sign-out-everywhere revokes every grant with the
  existing token backstop and deletes every session in one transaction.
  A deadlock retries the transaction once. Service accounts owned by that
  person stay live because their credentials belong to the accounts.
  Service-account reads return opaque key ids and public-key thumbprints,
  ages and rotation deadlines, never public JWKs, private keys or digests.
  Verified key-pair token use updates only `last_used_at` on the deadlined
  auth pool, after scope and role checks and at most once a minute. Stamps skip
  locked rows. A failed stamp is logged and authentication continues because
  last-use metadata is not an authorization decision. Credential and revocation
  reads still fail closed. Insertion cannot set the timestamp or the database
  clock of key creation.
  An anonymous principal is refused with the same 401 as no credential.

- Revoking a connection. An admin person (`revoke_connection`; a service
  account holding `admin` is refused and audited like a viewer) ends an OAuth
  grant or a CLI sign-in with `DELETE /api/v1/admin/connections/:id`. One
  transaction deletes the consent, the refresh and access token rows and the
  pending authorization codes (Better Auth keeps those in `verification`, tied
  to nothing, better-auth#11318), and writes an `oauth_revocation` row last.
  **An access token works only while its consent exists**: `authenticate` and
  the refresh grant refuse a token of any client but `mb-cli` and the service
  accounts when no `oauth_consent` row exists for its person and client that
  was made no later than the token (within the tolerance below). A code an
  exchange had already read before the revoke deleted it therefore gets no
  working token however late it is redeemed, and a person who allows the
  client again does not bring that token back. Access tokens are JWTs with no
  row, and the `oauth_revocation` row is what ends the rest: a token issued
  at or before `revoked_at` plus **5 s** (`CLOCK_TOLERANCE_SECONDS`, the one
  stated skew limit) is refused. The CLI makes no consent, so the margin
  and the row are its guards, and they hold without a clock bound on the
  exchange: a device exchange takes its tokens' issue time in the same step
  as its claim of the code, so one held for any time across a revoke carries
  an issue time from before it (tested by holding it past the margin). Both
  checks are one query on the deadlined pool; if it cannot answer, the request
  is refused with a 503. A connection id
  that names nothing answers like a malformed one
  (404), and a caller who may not revoke gets the same 403 whatever the id.

- The brand's files are public, because the sign-in page shows them before a
  session: `/brand/<name>` for each name in `apps/api/src/brand/paths.ts`
  (`brand.json`, `palette.css`, `look.css`, the icons, and the logo and mark as SVG or
  PNG), each written out in the public-paths list. No folder or prefix is
  public. Project fonts at `/brand/fonts/<name>` are additional exact public
  paths, taken from the checked `font_files` list in baked `brand.json` at
  startup. The list has at most 24 names matching the checked font grammar: at most
  16 of the project's own files and the vendored files of the pinned faces the
  look draws (`pinned-<face>-<subset>-<weight>.woff2`, copied by `mb build`
  from the CLI's own assets, OFL licensed, never from the project), so the
  sign-in, consent and device pages draw the look's faces under their unchanged
  `font-src`.
  No directory is public and no request path reaches a folder join. The
  loader refuses a font-directory link, a file link or a font over 2 MiB.
  Types come only from the fixed extension map: `font/woff2`, `font/woff`,
  `font/ttf` and `font/otf`. Fonts carry a SHA-256 ETag and `Cache-Control: no-cache`
  (a font is named by the project, not by its content, so a browser always
  revalidates), plus `Access-Control-Allow-Origin: null`, the origin of the
  report frame. It does not admit only that frame: any sandboxed or `data:`
  document on any site has origin `null`, so it gives nothing beyond `*`, and
  the fonts are public. The gate's public set for fonts is
  built from the same start-time list (`isPublic` takes it), and the route walk
  in `public-paths_security_test.ts` covers a branded app with a font.
  `look.css` contains only generated token values (on `:root`, and a tinted
  card's dark shadow) and font-face rules.
  The build rechecks settings and quoted font families at the CSS writer,
  so project CSS cannot enter this path. The report frame's font-src adds
  only the configured public origin's `/brand/fonts/` path; the SPA already
  permits its own origin. Every other CSP directive stays the same.
  `/brand/access.css` is public the same way, with the same headers,
  for the same reason, but it is the core's: its bytes are in the code
  (`apps/api/src/brand/access-css.ts`), hold no project value, address or
  colour, and answer whether or not the project has a brand folder. It is
  outside the map the folder is read through, so a project's file of that
  name, or a link, is never opened, and `brand.json` cannot name it. The rest
  are user-supplied files, checked by `mb build` and baked into
  the api image at `/project/brand`, root's and read-only, so a change is a
  reviewed commit and a new image. The api reads that folder once at start
  into a fixed map of those names, each with the one content type the map
  gives it, and a request is matched against the map: no request path is
  joined onto a folder, so an encoded slash or backslash, a NUL, a trailing
  slash, a different case and a file planted next to the real ones are 404 or 401. A literal `..` is resolved by the URL parser before routing, so
  `/brand/x/../mark.svg` is the request `/brand/mark.svg` and returns that
  file; a dot segment can only name another path, never reach a file. A link,
  a folder, a file over 1 MiB (4 MiB for the sign-in video), a sign-in photo
  or video whose first bytes are not the kind its name says, or a `brand.json` that names a file the folder
  lacks stops the start. Every brand response carries
  `Content-Security-Policy: default-src 'none'; sandbox` after the api's own
  (which has no `style-src`, so no inline style is let in by either),
  `X-Content-Type-Options: nosniff` and its exact type, so an SVG opened on
  its own runs nothing and is no same-origin document; the SPA shows them
  through `<img>` only. The api's own pages (sign-in, consent, device) show
  the brand's name, sign-in line and support contact as escaped HTML, link the
  support contact only as a plain `https:` URL with a host and no user or
  password (which would show one host and go to another), or as a `mailto:`
  address of plain characters with no `%`, `?` header or `#` (`mb check` and
  `mb build` refuse anything else, and the api refuses to start on it), and
  carry an `og:image` address that is absolute under `PUBLIC_BASE_URL`, while
  their favicon links are relative to this site. Their policy gains `img-src
<PUBLIC_BASE_URL origin>/brand/` to show the mark and the sign-in photo, which is images from the
  brand's own folder and no other path, `style-src` naming exactly
  `<PUBLIC_BASE_URL origin>/brand/access.css`,
  `<PUBLIC_BASE_URL origin>/brand/palette.css` and
  `<PUBLIC_BASE_URL origin>/brand/look.css`, read in that order, with no
  `'unsafe-inline'`, `'self'`, hash or prefix, and
  `font-src <PUBLIC_BASE_URL origin>/brand/fonts/`, as the report frame has. Stylesheets from `<link>` pass both policies (the
  api's has no `style-src`, so its `default-src 'self'` lets in same-origin
  files), while an inline `<style>`, a `style=""` attribute and a stylesheet at
  any other path are refused, which real Chromium proves. `palette.css` is not
  CSS a commit can change: `mb build` writes it from the project's palette. A
  file planted at `brand/palette.css` is ignored, and a value that is not a hex
  colour or a key that is not a role stops the build
  (`apps/cli/tests/dev/brand_image_security_test.py`), so a commit changes
  colours and nothing else in it. `look.css` reaches these pages under the same
  rule: `mb build` writes it, last, from checked settings, a file planted at
  `brand/look.css` is ignored, and it holds only generated token values and
  `@font-face` rules whose sources are checked font names under
  `/brand/fonts/`. One token is the sign-in photo's focal point,
  `--sign-in-position`, which the panel's `object-position` reads: it is
  written only from `components.sign_in.position` after `mb check` has
  accepted a keyword (`center`, `top`, `bottom`, `left`, `right`) or two whole
  percentages from 0 to 100, and then as the canonical `N% N%` pair
  (`apps/cli/src/metrics_book/brand/media.py`, `position_of`), never as the
  project's own text, so no other CSS can ride in it. Its selectors are `:root`, and, for `shadow.card: tinted`,
  `.dark` and `:root:not([data-theme])` inside a `prefers-color-scheme: dark`
  rule, which set `--shadow-card` to a fixed value. So it can change corners,
  the card shadow, the logo height, the text and display fonts and the glass tokens (fixed
  values and an opacity step computed from the checked palette,
  `brand/material.py`), and cannot hide anything or move anything but the sign-in
  photo's focal point. The
  redirect address, client ID and checked host are drawn in the system
  monospace, written as a literal in `access.css` rather than a token, so no
  project font draws them. A project font can draw the client's self-declared
  name and the page text; only the project that bakes the image chooses it. `mb build` refuses every palette rule finding,
  including `ink` equal to `page` at 1.00:1, even with `checks.off: [palettes]`.
  It returns `mb brand check`'s codes and suggestions. All access-page text sits
  on measured pairs, with two exceptions on the sign-in page's brand panel,
  drawn in the picture's place when a brand sets `components.sign_in` text. Its eyebrow is the dark `accent`
  on the dark `surface`, a pair only `mb check` measures when a brand sets an
  eyebrow (`apps/cli/src/metrics_book/brand/check.py`); the api does not
  measure it at start. Its headline and line sit on the dark `surface` under
  the `gradient-start` and `gradient-end` glows, which no rule measures: the
  glows are decoration drawn at half opacity, and a palette whose gradient
  roles wash out that text passes every check. A brand's sign-in photo
  (`components.sign_in.image`) replaces the glows: the text sits at the
  panel's foot on the overlay's darkest stop, the dark `surface` at 85%, and
  `mb check` measures each text on that stop over a white and a black pixel,
  whichever is worse (eyebrow and line 4.5:1, the 36 to 52 px headline 3:1). The
  photo itself is not measured, and the overlay is drawn by `access.css` from
  the `surface` role with opacity and masks, so no project CSS draws it. The
  photo and video are the project's own files, reviewed in git, which `mb
check` and `mb build` know by their first bytes and headers only (JPEG,
  PNG or WebP within 1 MiB and 1200 x 800 to 4096 px; an MP4 of H.264 with
  no sound within 4 MiB and 30 s) and never decode; the browser decodes them,
  as it does the logo. They are served to anyone exactly as committed, and mb
  strips nothing, so a file whose metadata gives a place is refused as
  `brand.media_metadata`. In a photo: EXIF GPS latitude or longitude (the GPS
  IFD's tags 2 and 4) and XMP GPS keys in the header chunks (a JPEG's APP1, a
  PNG's `eXIf` and uncompressed text, a WebP's `EXIF` and `XMP `). In an MP4:
  `©xyz`, `loci`, Apple location keys or XMP GPS keys in `moov`, a track's
  `udta`, `meta` and `ilst` (where exiftool writes ItemList:GPSCoordinates),
  or a top-level `meta`, `keys`, `XMP_` or `uuid` box; and any track whose
  handler is not video, sound or timecode (a subtitle, `meta`, `gpmd` or
  `camm` track, where a drone or action camera writes its GPS). It fails
  closed: a metadata block that does not parse (an unknown EXIF byte order,
  an IFD that runs past its block, an APP1 that starts `Exif` without its two
  NULs, boxes that do not fit) and boxes nested more than 8 deep are refused
  too, with the same code. The search uses `find` over the file's bytes
  with bounds and a depth cap, so a hostile nesting costs neither stack nor
  memory. It is a guard against an honest slip, not a scrubber: other
  metadata (a camera model, a capture time, an encoder tag) and anything in
  the image or video data itself are served as they are. Residual sources
  that are not checked: a compressed PNG text chunk, IPTC place names, bytes
  after a JPEG's EOI (an MPF or motion-photo trailer), EXIF's `GPSDest*` tags
  alone (only latitude and longitude of the position are read), and MP4 `free`
  boxes. Each is served at one fixed path with its name's type,
  `nosniff` and the sandbox policy, the video in byte ranges. The sign-in
  page's policy gains `media-src <PUBLIC_BASE_URL origin>/brand/` only when the
  brand has a video, and nothing else: no `script-src`, so the pause control
  is a checkbox styled as a button that hides the moving video and shows the
  still (WCAG 2.2.2's "hide"), by keyboard too, for the page's life. Hiding is
  not pausing: the browser may keep decoding a hidden video, which costs power
  and no privacy. The video's `<source>` carries
  `media="(min-width: 1024px) and (prefers-reduced-motion: no-preference)"`,
  so below 1024 px and under reduced motion no video is asked for, which
  Chromium proves (`apps/api/src/brand/access-css_security_test.ts`). A
  browser that ignores `media` on a video source (Chrome and Firefox before 120) fetches and plays it there, hidden by CSS; the photo is fetched below
  1024 px in every browser. The panel's one control is that checkbox; it
  posts nothing and sits outside every form. Chromium measures text, input values, placeholders and
  provider buttons at 4.5:1 or better, under the pointer too, with two palettes
  that pass every rule and blank unmeasured pairs
  (`apps/api/src/brand/access-css_security_test.ts`). Focus uses `ink`; Chromium
  measures 3:1 on Allow, Deny and a field in both modes when accent equals page.
  Scripts and frames stay closed; fonts load only from `/brand/fonts/`. Form targets do not: the api leaves
  `form-action` unset on purpose (`apps/api/src/http/security-headers.ts`), so a
  planted form or a planted `formaction` does post to another origin in real
  Chromium. That is not reachable today, because each form's action is fixed
  and every value is escaped. The consent and device pages send
  `Referrer-Policy: same-origin`; the sign-in page sends the api's
  `strict-origin-when-cross-origin`, so another site gets its origin only. A
  refused sign-in's `/api/auth/error?error=<code>` redirects to
  `/sign-in?error=<code>`, where the code only picks one of the page's own
  sentences: neither it nor `error_description` is shown. The connector's
  `serverInfo` names the brand as
  `title` and its icons as absolute URLs under `PUBLIC_BASE_URL`, built from
  fixed file names, never from brand text.

Tests: the public-paths rule over the route table, token audience and
expiry, refresh reuse, the origin check, the headers, the body limit, the
rate limits and the count's pool (`apps/api/src/http/http_security_test.ts`),
the dev sign-in
locks, the declared sign-in options
(`apps/api/src/auth/sign-in-declaration_security_test.ts`,
`apps/cli/tests/secrets/sign_in_declaration_security_test.py` and the page's
order and label in `apps/api/src/auth/sign-in_security_test.ts`), the device flow (`apps/api/src/auth/device_security_test.ts`), service
accounts (`apps/api/src/auth/service-account_security_test.ts`,
`apps/api/src/services/service-account-keys_security_test.ts` and the key
table in `apps/api/src/db/grants_security_test.ts`), and API keys
(`apps/api/src/auth/api-key_security_test.ts`,
`apps/api/src/services/service-account-api-keys_security_test.ts` and the API
key table in `grants_security_test.ts`), the brand's files, their headers and
their path tricks (`apps/api/src/brand/brand_security_test.ts`), the core's
stylesheet and the page policy in Chromium
(`apps/api/src/brand/access-css_security_test.ts`), the brand on the api's
pages (`apps/api/src/brand/pages_security_test.ts`), the connector's
`serverInfo` (`apps/api/src/mcp/server-info_security_test.ts`), the build's
checks (`apps/cli/tests/dev/test_brand_image.py` and
`brand_image_security_test.py`, which holds the support link, the links and
the stage), and revoking a connection
(`apps/api/src/services/connections_security_test.ts`, with the races and the
stalled database).

### B2: the api, Cerbos and Postgres (`app`)

The operator supplies `DATABASE_ALLOWED_HOSTS` outside the project through the
API's Compose passthrough. Unset permits only `postgres`; an explicit list
replaces that default. Project manifests and encrypted files cannot set it.
All three API database URLs use pg's connection-string parser to check the
effective TCP host, including query overrides. Missing hosts, sockets,
multi-host strings and nested connection strings refuse with setting-only
errors. Host names are matched case-insensitively, with no wildcard or port.
This controls configured destinations, not DNS answers or a compromised API.
An operator-approved host or its DNS can still receive database credentials.

Warehouse resource settings read the warehouse type from the reviewed project
image. A live original admin session or fixed mb-cli access:write grant and
Cerbos permission authorize each change. The access owner rechecks the live
admin and records before and after policy values in the same transaction.
The API and jobs can read the policy. Only jobs can reserve warehouse capacity.
The reservation function serializes by warehouse, charges the overall and
profiling allowances in one transaction, and remembers its decision key to
avoid charging a provider-idempotent retry twice. Policy updates and resets
share that lock and require the client's observed policy revision. A reset
advances the revision and keeps today's reservations and usage. A new day's
first reservation removes keys more than 30 days old. Daily usage survives
backup with the policy and reservation keys. The
monitoring route exposes fixed warehouse and scope labels for soft threshold
crossings through its existing credential check.

A metered pipeline starts under the same lock only with daily headroom. Its
jobs-only metering functions persist a provider invocation ID before launch and
add each increase in cumulative observed usage once. The meter must cancel at
the hard threshold and submit final usage after provider settlement. Work can
exceed the hard threshold between samples. Until exact settlement, the pending
invocation blocks further monitored pipelines and statement reservations for that
warehouse. A new worker recovers it under the exclusive pipeline lock using the
same provider invocation ID. Missing evidence leaves admission held after a
restart or policy reset. A run crossing UTC midnight must stop and settle its
final usage against its start day. Backup preserves unresolved invocations and
their receipts.

The worker acknowledges each registered provider submission through a private
inherited Unix socket only after its app database transaction commits. The
unprivileged child receives no database authority. Messages carry short
submission identifiers and provider coordinates, with frame and row limits.
BigQuery uses a preregistered job ID and checks the exact project, location and
invocation label before observing or cancelling it. Snowflake registers the
connector request ID before submission and records its query ID after response.
Recovery can match the unique request marker in the same provider user's
history. A missing or ambiguous response stays pending. Terminal evidence must
cover every registered submission. The absence of history rows cannot settle
a recorded request.

Migration 0027 adds compact access storage ahead of the People and CLI write
services. The existing file assignments remain the live admission source until
that conversion lands. Database grants protect assignments and suspension
columns. Access functions run as `access_owner`, a NOLOGIN, NOINHERIT role
with no runtime membership, schema creation or old-audit modification rights.
An invoker trigger refuses reserved access/impersonation audit actions and
actor context from ordinary writers. Local claims and their audit commit together.

Assignment and impersonation changes, identity deletion, and provider proof or
ban changes update the singleton revision before row locks. Admission explicitly
reserves it before inserting a new identity. Ordinary profile, session and token
writes remain independent. Nested admission work shares the identity transaction.
The revision update also aborts stale repeatable read writers.
A deferred constraint preserves an initialized deployment's
verified, unbanned direct admin. The required `access_admin_guard` check and
image-build gate keep `admin/manage_access` unconditional and exclusive to
the literal admin role. Only the local claim function can stage a protected
pending recovery beside an ordinary live matcher. A separate folded-address
and provider key refuses a second pending recovery. Acceptance locks state,
requires the matching verified person, uses the database clock and atomically
merges admin into the canonical assignment while preserving its attributes.
Expired ordinary invites contribute nothing. The consumed claim retains its
canonical assignment FK, so replay after revocation cannot grant admin again.
Recovery can unsuspend that person, with the prior suspension recorded in the
same reserved audit event. Neither staging nor acceptance can disable the
last-admin guard. Both functions are migrator-only until the admission service
supplies authenticated provider proof.

The restore sandbox inventories exactly the access tables, keys and constraints.
It skips archived access function bodies and triggers, installing five trusted
literal CHECK helpers before restoring tables. Assignment and singleton state
data survive backup; impersonation contexts are excluded with session data.
Offline full recovery preserves function ownership, then restores exact ACLs for
22 functions under `SET ROLE access_owner` and 13 under `SET ROLE sync_owner`.
Temporary schema CREATE grants are revoked on success or failure.
The complete grant matrix and role checks remain required before traffic opens.
Full credential cleanup still awaits follow-up integration. This storage
foundation must not be released on its own.

Phase 7 read reports are GET-only, authenticate before parsing and use no-store.
After authentication, a sent Sec-Fetch-Site other than same-origin or none,
or a foreign Origin, refuses before service work without an audit row.
Requests with neither header pass; browsers supply Sec-Fetch headers only on
HTTPS. Better Auth bookkeeping may run before that refusal. Queue POST routes
check Origin and Sec-Fetch-Site but do not require a JSON content type.
Cerbos precedes service input validation, so denied malformed reads still
record a denial. Per-principal allowances precede Cerbos and audit.
Doctor/check return HTTP 200 with failed checks in their bodies; the CLI exits 1.
Top/run/diff contain no SQL. A non-disk request id looks like a missing disk id.

Query SQL in query_execution can hold filter literals. Its owner is migrator;
api_rw reads and inserts only request_id/sql/git_sha. jobs_rw reads and deletes,
backup_reader holds no SELECT and backups leave its rows out, and other application
roles have no access. Deletion is
not restricted to expired rows: a jobs credential can erase recent evidence.
Audit remains append-only. Reads enforce 30-day expiry independently of cleanup.
Ops/read plus current dataset query permission allows another person's compiled
SQL and plan, literals included, on every inspection.

Compiled SQL in compiled_sql is shared by every api process. api_rw reads,
inserts and deletes rows and updates only sql and used_at; backup_reader holds
MAINTAIN only, to lock it for a dump (until migration 0130 it also kept the
SELECT it inherits on every table), and backups leave its rows out. A row holds SQL, AQL and
input for a request no row rule shaped, so it names no principal and no rule
value, but it can hold a caller's filter literals, like query_execution. Rows
are never trusted with what runs: each request proves the stored SQL, and when
anfra streams other SQL the row is deleted and the streamed SQL is proved
before a row is read. A writer of the table can therefore refuse queries whose
planted SQL fails the proof, and make the warehouse run a request's real
compile once per planted row, but never change what a query reads ("Compile
each governed query once", below).

Kept answers in kept_answer are shared by every api process too, under the
same grants as compiled_sql. A row holds an answer's header, or its rows
already masked for a mask set that unmasks no tag, so no tagged value sits
in it in the clear, under a MAC derived from `AUTH_SECRET` that the api
checks before it serves a row ("Kept answers across a restart", below).

Request inspection rechecks query traces and model dataset permissions on every
poll. Model checks first require a passed catalog_sync matching the API SHA.
With stale catalog evidence, an exact hidden model request id can reveal a
409 and sync id where a random id returns 404. It still requires ops/read.
Passed reports require exactly one ops/result step, at most 1 MiB, the run's
git_sha and a matching report kind. There is no content hash of this database
report. The API trusts jobs_rw and does not scrub scalar strings a second time.
Failed/skipped requests expose fixed metadata, not run.error or log_tail.

Budget checks use createOpsAction for ops/read on budgets. Their read-only,
repeatable-read transaction has a 5-second statement timeout. They disclose
names, values, maximums, evidence counts and windows, never selectors, SQL,
plans, step detail or principal ids. measure(now) has no authorization itself.
Main loads the bounded reviewed budgets once and gives both ops checks and
telemetry separate ops pools, never limiterPool.

GET /api/v1/ops/metrics checks an API-audience credential and ops/read before
measurement. Each scrape records a decision and result; either audit failure
refuses the response with 503. It is absent from MCP and has no CLI leaf.
The monitoring role may read only the exact ops resource metrics. Scrapes do
not count themselves in audit-event totals. Closed labels name budget entries,
reviewed step kinds/events, catalog datasets and declared service accounts.
Backslash, quote and newline are escaped. SQL, request/principal ids, URLs,
email and keys never become labels. Ops/read still reveals dataset names and
latencies to a scraper without dataset query rights. A small dedicated pool
and 5-second statements bound audit-log reads on every scrape. The API's
last whole-minute event-loop delay, with only the labels quantile 0.99 and 1,
and that minute's close time reveal process load to an ops/read scraper.

Authentication failures use bounded in-process counters on seven fixed route
labels, without address, provider, reason, path or credential. Anonymous callers
can raise them; resets can under-count them. They signal volume, not a breach.

embedding_usage requires exactly one cause matching purpose: query request_id
for api_rw, document run_id for jobs_rw. Column grants prevent either writer
from supplying the other's cause. duration_ms is NOT NULL and non-negative.
request_id is a correlation, not a foreign key: usage precedes audit. Runtime
roles can still fabricate their own cause id or name any run; reviewed search
and catalog writers establish the meaning.

Ops reads and queued jobs share the API credential and Cerbos boundaries.
Ops reports, request inspection and job writes each use their own two-connection
pool with statement and client deadlines. Separate credential and query-evidence
pools keep reads from occupying authentication, revocation, rollback or evidence
connections. API-key checks keep ten credential connections. One API process
can open at most 68 connections, 72 with syncs, keeps an idle one five
minutes and holds as many of the audit, rate-limit and main pools open as it has anfra query slots (2 to 6 each) while it runs; the shared Postgres budget is recorded in
`docs/decisions/postgres_connections.md`. An exhausted credential pool answers
503 without database details. The existing
per-principal ops action limiter bounds reads before database work.
Every queued job requires a person. API bearer tokens additionally require
`ops:write`, issued only through the CLI device flow on explicit request.
The default CLI scope stays `metrics:read offline_access`. Browser sessions
continue to require Cerbos permission. Service accounts and MCP clients cannot
receive `ops:write`. It is absent from provider defaults and MCP registration,
CIMD, consent and refresh grants. Authentication refuses a write scope on any
client other than `mb-cli`. `ops:write` cannot be combined with `offline_access`:
write access lasts one hour, then a person must grant it again. No refresh token
is issued, and legacy refresh grants holding the scope are refused. This prevents a renewable write credential.
Scope refusals are charged before validation, audited as deny without an allow
decision row, and return `ops_scope_required`. Scope whitespace is normalized
before the write/offline and service-account refusals, including Unicode
whitespace. Only a rollback
whose credential and Cerbos checks pass keeps the existing emergency bypass of
exhausted request allowances. Invalid-input and `ops_busy` rollback refusals
consume allowance and answer 429 when it is exhausted; they do not gain that
exception. A quota refusal after a recorded allow decision records its
`rate_limited` outcome rather than leaving the decision unfinished.
A lock on `run_step` can stall reports while rollback still queues. An exclusive
lock on `run` also blocks the job request's foreign-key relation lock, even with
a null `run_id`. The five-second statement deadline then answers 503 honestly.
Rollback can queue once that rare lock ends. Separate pools do not remove this
Postgres relation-lock dependency.
A person explicitly approves this operational grant with
`mb login --scopes ops:write` on the deployment's device page. It requests
`metrics:read ops:write`, without offline access, and lasts at most one hour.
It has no refresh token. The CLI stores it with its origin and expiry in
`~/.config/mb/ops-write.json`, mode 0600. An agent running as that user can
read this file and use the approved grant. The ordinary read login and its
active origin stay in `credentials.json`, unchanged. Only job enqueue calls
use the write grant. Rollback spends it under the credential lock before sending
the POST, then releases the lock. Only a definite refusal restores it: a 4xx
other than 401, or a transport failure known not to have reached the server.
Uncertain outcomes, malformed 202 replies and process interruption leave the
local grant spent. This allows one potentially accepted rollback per approval
through the CLI. Other jobs may use it until expiry. Enqueue 401 removes a
rejected grant. Expiry falls back to the read credential, whose server-side
403 suggests fresh device approval on the same origin. Logout removes both
credentials, including a corrupt write file.
The CLI spends its copy; the server does not revoke it. A process that read the
file can queue jobs until expiry. Rollback requires `expected_run_id`.
Without `--expect`, the CLI reads the confirmed serving stamp and refuses with
`ops.expected_run_required`, its value and the exact command to name that run.
It queues nothing and spends no grant. A failed discovery read also spends nothing.
The read uses ops/read and the shared query allowance. Null means no confirmed
publish yet. With `--expect <run_id>`, the CLI skips discovery, sends that exact
`expected_run_id` and spends the local approval before the POST. Held read pools
and a full query bucket cannot block that explicit emergency request.
Under the build lock, the worker compares with the warehouse. It parses the latest
open intent first, so malformed intent refuses with `rollback_intent` as a
deliberate alarm until a recorded live publish clears it. The worker never reads
the stamp. Intent only answers whether the switch landed: when the warehouse
serves its target and the original run differs from that target,
the baseline is the intent's original run; otherwise it is the served run.
Before saving fresh intent, the worker also requires the run returned by target
selection to equal the expectation. A publish inside target selection refuses
with that newly served run in `value` and leaves its data untouched.
A null baseline refuses. A mismatch fails `rollback_run_changed`, names the
baseline in `value` and switches nothing. A landed-switch refusal names both
runs and says to pass the original run with `--expect` to confirm it. Other
refusals name the run in `value` and say to decide again, then pass that run with
`--expect`; they do not send the caller back to a possibly stale stamp.
Null, nil UUIDs and missing expectations are refused at the route. Legacy empty queue bodies cannot
switch, including with a forged null stamp. Any warehouse without a served run
refuses with `rollback_run_changed`, value null and a suggestion to publish.
Physically published runs need no recorded publish or rollback step to roll back.
A forged or stale stamp cannot move what is served. It still supplies the API
display and no-flag discovery value, so the first expectation may be refused.
A person inspects the refusal and passes its `value` with `--expect` after deciding
again. This recovery can cost another approval. Only a landed switch reuses
intent. Otherwise the worker chooses a fresh target from the warehouse and saves
a new intent, including after pre-switch failure or forged targets.
Any later passed live rollback or live publish closes older intent; benchmark
steps do not. After an unrecorded publish and rollback, confirmation records the
landed target without a second switch. Repeating the original expectation then
refuses, even when the stamp did not change.
Accepted residual: a forged passed live rollback row closes a landed intent.
A request explicitly naming the served run can then undo it. The caller still
names the run that moves.
A deliberate next rollback names the newly served run. A person must inspect an
uncertain POST outcome; the CLI does not advise resubmission, even after a 404.

Named residual: ABA with an unexecuted request. A request expecting run 1 can be
delayed while a publish and rollback return the served run to run 1. Delivery can then
move run 1 to run 0. This needs a delayed POST delivered within its write token's
one-hour lifetime and an earlier retained run. Neither the explicit flag nor the
local spent grant is a generation counter.
Accepted job ids survive polling failures; inspection guidance forbids
resubmission, even after a 404. HTTP correlation ids use `http_request_id`
in job command results and are never substituted for a job id. Accepted ids are
also flushed to stderr before polling. Uncertain-write guidance keeps the origin
and POST time for audit lookup. A person with ops_reader must ask an administrator
for that lookup rather than being directed to an audit command they cannot use.

Crossing: authorization questions, the api's reads and writes.

- Cerbos decides every data request before it reaches anfra, report
  queries included. Roles are resolved on every request from the rules the
  process loaded at start, which are baked into the image, so a rule change
  takes effect with the next image. Full role lists are never kept in a token
  or session. A narrowed service token keeps `sa_role`, which is checked against
  the current declaration on every request.
- Stored result pages and CSV downloads accept a bearer or session. The query
  quota is charged before the owner lookup for bearer and session reads.
  Download links use their own address and token counters. Another principal's
  id and a missing id both return 404 `not_found`. After ownership is established,
  Cerbos decides `query` on the stored dataset again before any row is read.
  `read_query_result` and `download_query_result` decision and result audits
  include failures and the rows and bytes served. These reads never call anfra.
- MCP `query` and `get_query_page` return one page and a fresh `csv_url`.
  The page tool uses the same ownership, Cerbos `query` decision and
  `read_query_result` audits as REST. A result belongs to a principal,
  independent of credential or audience: that person may read it through
  either transport with the appropriate credential. An MCP token on REST
  still gets 401. Missing, malformed and other principals' ids, with or
  without a cursor, and revoked dataset grants return identical `not_found`
  bytes. CLI pages and CSV reads use these same checks; a revoked key or
  session stops the next request (`cli-query-results_security_test.ts`).
  Each MCP batch item takes query quota before minting, at most 60 links
  per principal per minute with the production limiter; over quota mints none.
  REST keeps `csv_url` relative. MCP makes it absolute from its configured
  resource origin, never the request's Host.
- A signed-in reader's page read, like an MCP query, sends a stored answer
  before the stored result is published (decisions/semantic.md). It leaves
  only after the query's own Cerbos decision, audit, proof and masking, as
  before, and holds the same masked rows the writer inserts: its first page,
  or for a signed-in browser read every row when they fit 4 MiB and the
  process has room, the audit recording the whole answer either way. Until
  the writer's transaction commits, the result is a receipt that `page`,
  `csv` and older replicas serve no row of: a page or CSV request waits for
  the publication up to four seconds, then gets `result_pending` (at once
  while the waiter caps are full), or `result_publication_failed` if the
  writer rolled back, a failed queued insert included. The receipt names the
  owner, and every wait and read keeps the ownership and Cerbos checks above.
  Anonymous readers and page exports never hand off. A page read's writer
  holds at most 8 MiB of unanswered inserts (about twice that on the heap).
  One page read holds at most three result writers at once, its alert value
  queries and a writer still publishing in the background included, so one page read leaves every other
  reader one of the four result connections; a fourth stored answer waits
  for a slot. A writer also hands off only while two result connections are
  free when it finishes. Several readers together can still fill the pool,
  as before: a stored answer or a page read then waits up to two seconds for
  a connection and answers `unavailable`. The receipt admission (one pending
  per owner, four and 512 MiB per deployment) bounds the background writers.
- Cursors are unsigned and bound to a result and sort. Forging one can skip
  rows only within the caller's own result, never past `total_rows`. Sort
  names resolve to column indexes, never SQL text; Postgres sorts typed
  numbers, dates and text with ordinal as the final tie breaker.
  MCP sizing includes the JSON-RPC id, absolute link and escaped text copy;
  pages are halved until they fit 2 MiB. A single row that cannot fit refuses
  as `answer_too_large`. A failed first query deletes its result, so it has
  no CSV recovery; a refused page read leaves the existing result available.
  Link envelopes are reserved at fixed size before insertion and reservations
  release on mint, audit and batch failure. A page link whose answer then
  fails its audit can remain undelivered until expiry. The audit writer
  digests every string containing `mb_dl_`, whichever adapter passes it;
  MCP tool refusals and logged query errors redact it.
- `/api/v1/downloads/<token>.csv` is public at the credential gate because
  a hosted MCP client holds no API credential. Its route checks the token
  itself. Links carry 32 random bytes after `mb_dl_`, last 15 minutes, and
  permit retries. REST and MCP query and page answers mint a fresh link during
  response preparation. An insert failure refuses the whole answer as
  `unavailable`; a failed POST also deletes its newly stored result. The fixed
  link envelope is charged to the held-answer budget before the insert waits.
  Only the SHA-256 digest, owner, result and minting credential
  binding reach Postgres. Postgres refuses a link with no binding. Each request
  checks expiry and revocation of the link and its session, OAuth grant or
  service account credential. Current project rules supply roles and
  attributes again. Authentication and link downloads share one credential
  liveness check, including current service account `source_cidrs` against
  the address resolved through `TRUSTED_PROXIES`. An unreadable address
  cannot satisfy a range. Unknown, expired and revoked links answer the same
  `not_found` 404 as a result the owner cannot read. The existing owner,
  Cerbos, CSV admission and audit path serves the bound result, with
  `via: download_link`; no request parameter selects a different result.
  Counters in Postgres charge the client address first at 120 requests per
  minute, stopping before any token lookup when refused. Only a live link's
  digest gets a token counter, also at 120 requests per minute. Counters use
  `auth.rateLimitPool`, separate from link and credential lookups on
  `auth.deadlinePool`, so anonymous counting cannot queue ahead of token
  checks. A counter or initial link lookup failure answers 503 `unavailable`.
  A live link's result metadata read still uses the main pool, behind both
  counters. IPv6 addresses count by /48 on this route, so a delegated home
  prefix shares one bucket. There is no overall cap on counter rows; IPv4
  botnets are limited at the proxy. The token never enters the api's logs,
  errors or audit rows. The request log names
  `/api/v1/downloads/[link].csv`. A reverse proxy's
  access log can still record the original path, including the token, unless
  the operator configures it to redact that path. The download filename is
  fixed and contains no token. The link is a bearer credential: someone who
  receives it can download that one result until expiry or revocation,
  subject to the owner's current access and source ranges. A stream already
  running continues after revocation; the next request is refused.
  No production code sets `query_result_link.revoked_at` today; it remains
  available for a person to revoke a link by hand. The existing hourly sweep
  deletes expired link rows independently of their result's 24-hour expiry.
- Report exports fetch the stored CSV through the same-origin API client with
  the session and a 512 MiB read cap. The host saves a Blob URL with
  `pictureFilename`'s cleaned CSV name and revokes the URL after the SDK clicks
  the download anchor. A failed fetch returns a plain report error without
  starting a download. The server's fixed `query-result.csv` header stays;
  no report input selects that header. The host's existing CSP permits the
  same-origin fetch and download. The report frame's CSP is unchanged.
- A CSV read asks Cerbos for `query`; there is no separate export permission.
- A separate four-connection result pool serves writers and readers. CSV
  admits one stream per principal and two per deployment, refusing excess
  streams with 429 `busy`. Transaction advisory locks enforce deployment
  admission, and idle transactions expire after 60 seconds. SQL cuts pages
  at 2 MiB read from the store, serialized (framing, metadata and cursor
  reads included; a page always returns one row, so a read can reach its
  metadata plus one stored row), and CSV chunks at 4 MiB before cells reach
  the api. A single row over 2 MiB is refused while writing. The store reads
  a page's metadata once and counts it in the cut;
  cursor comparisons stay inside Postgres. CSV candidate windows adapt to
  the previous chunk to bound repeated reads, and streaming uses
  backpressure, cancellation and the existing send-rate requirement.
- The store caps live results at 256 MiB per principal and 2 GiB per
  deployment, with 256 MiB per result. The owner's oldest results go first;
  at deployment pressure other principals' oldest results can go next.
  Anonymous reads expire at 1 hour; other reads expire at 24 hours. The core hourly `expire_query_results` runner
  job calls only the fixed-search-path security-definer function as `jobs_rw`,
  with no right to read results. It deletes expired results, rows and links,
  plus expired links to live results. One query may write 256 MiB into the database holding auth
  and audit. String CSV cells starting with `=`, `+`, `-`, `@`, tab or CR
  receive a leading apostrophe; number and date cells retain their values.
  This formula protection changes the spec's exact-value wording and must
  be flagged for Martin in the pull request.
- A dataset the principal may not describe answers exactly like a missing
  one, so a refusal does not confirm it exists. Both take the same work (one
  Cerbos call, one audit write) and answer with the same bytes; a name that
  is no dataset name, a NUL included, is logged as `(invalid name)` with its
  SHA-256 and answers the same way.
- Ops query reports expose dataset and governed metric names and timings across
  datasets to `ops/read`. Caller categories contain only principal kind and
  transport, never principal ids. Ad hoc AQL aliases do not enter metric evidence.
  Candidate reads commit and release their connection before one Cerbos batch
  checks current dataset query permissions. Only allowed datasets reach the SQL
  read, which enforces the trace's 30-day age limit. Missing datasets or traces
  redact SQL and its hash, including the item name, to prevent offline guesses
  of compiled literals. Each revealed SQL has a `read_query_sql` audit row with
  the dataset and original query request id as its resource id. An audit failure
  refuses the entire report. SQL samples group by dataset and hash, so identical
  SQL in different datasets remains separate. Within one dataset, grouping still
  reveals SQL equality and which request represents repeated executions. Tied
  durations use request ids, never hashes, to avoid revealing hash ordering.
  Query metric attribution resolves anfra column provenance against the dataset's
  declared metrics; caller aliases, including names matching another metric,
  never become metric evidence.
- Cerbos fails closed. Unreachable, erroring, slow past 2 s, or an answer
  that does not name the resource and action asked about, in the order
  asked, refuses the request (503). A batch that names one kind and id twice
  is refused before it is sent.
- Each authorizer bounds the api-to-Cerbos boundary to 8 active calls and
  512 waiting calls in arrival order. A full queue refuses immediately;
  a wait past 10 seconds refuses without sending. The 2 s decision timeout
  starts at admission, and success or failure releases the slot. No decision
  is cached across requests. Waiting holds no database connection: describe
  and catalog visibility precede transaction checkout. A flood can still
  deny other principals service within these bounds. Replicas multiply them.
  Tests: `apps/api/src/access/authorize-queue_security_test.ts` and the
  369-call role matrix in `visibility_security_test.ts`.
- A dataset name has one validator, `NAME` in `apps/api/src/access/catalog.ts`:
  1 to 128 letters, digits, `_`, `.` or `-`, and not only dots. The catalog
  loader refuses any other name at start and the service applies the same
  constant to every request, so the list of visible datasets can never hold a
  name that `describe` refuses.
- The list of datasets a principal may see (`visibleDatasets`) is decided once
  per request: one Cerbos `describe` question per 50 datasets, all asked
  together, each with at most 10 s queue wait and a separate 2 s decision
  timeout after admission. There is no shared 2 s list deadline. A name the catalog lists twice is refused
  before any question is sent. Cerbos or the catalog failing answers 503,
  never a shorter list. The function writes no audit row; the route that calls
  it records the request.
- Every not-found refusal (dataset, metric, term, node, report) is made by
  `notFound()` from fixed strings in `apps/api/src/services/codes.ts` that name
  no item and carry no value, and `ServiceError` refuses to build one any
  other way. A hidden item and a missing one therefore answer with the same
  status, headers and body.
- **A dataset is decided by its declared domain, baked into the api image**
  (access by domain, phase 2, `docs/decisions/access.md`). A dataset's tags,
  template, domain and restricted flag come from `catalog/datasets.json`, which
  `mb build` writes into the api image from the project's `semantic/` datasets
  and `access/domains.yml` (anfra 0.14.2's `show` does not give tags). The
  declared domains and their flags come from `catalog/model_domains.json`,
  which the project's jobs image writes in its build stage and the api image
  copies. Both files are root's and mode 0644, so the api cannot change them;
  the api reads both once at start and does not start with either missing or
  malformed, with a dataset naming a domain the map does not declare, or with
  a dataset flag that differs from the declared one. Cerbos reads
  `R.attr.domain`, `R.attr.restricted` and `R.attr.declared`, each checked for
  presence and type: `viewer` reads a declared domain that is not restricted,
  `<domain>_viewer` reads its own domain, and a dataset without a declared
  domain goes with `declared: false` and is admin's alone. No shipped rule
  reads a tag, so the retired substring rule (`sensitiv`, `restricted`,
  non-ASCII lookalikes) no longer guards anything; a misspelt or lookalike
  domain is refused by `mb check` (`domains.undeclared`) and at api start.
  Nothing the jobs lane writes at runtime decides a dataset: a service that
  reads a dataset's tags from `catalog_node` must not send them as its
  attributes, and alert sources ask the baked catalog
  (`apps/api/src/services/alert-source.ts`). `authorize_security_test.ts`
  proves a restricted domain closed to `viewer` and to every other domain's
  viewer, alone or together, and malformed attributes open nothing.
  `template-views_security_test.ts` proves the template's anonymous and
  `marketing_viewer` views unchanged. **The reader that makes the file is a
  trust input**: `metrics_book.semantic_rules.aml`, the one `mb check` uses. If
  it reads a tag differently from anfra, access follows the reader, not anfra:
  a `\s` read inside `domain:` would move a dataset into another domain. So the
  reader refuses any string escape but `\\`, `\'`, `\"`, `\n`, `\t` and `\r`,
  and `mb build` and `mb check` fail on it. A dataset anfra knows and the
  catalog lacks is refused like a missing one, and a test fails when the
  catalog for `examples/ecommerce` and anfra's `show` list different datasets.
- **A project's older policies keep the older boundary.** The project owns its
  copy of `access/policies`. A copy from before phase 2 reads tags, not
  `restricted`, so declaring a domain restricted would close nothing. The
  required `domains` check and the api build's `model_domains` stage both
  refuse that state (`domains.policies_outdated`), reading the parsed YAML:
  `open_reader` and `domain_reader` must test `declared` and `restricted` in
  their conditions, and `domain.yaml` must define the `domain` resource's
  `open`, so a comment naming the attributes does not pass. `mb access
policies sync` writes the core's copy, all or none, and refuses to replace a
  shipped file the project changed unless `--overwrite` names it
  (`access.policies_overwrite`), so a project's narrowed rule is not widened
  silently. The `domain` resource is where a project widens who opens a
  domain; phase 3 asks it for models.
- **The retired sensitivity tag fails closed everywhere it could open.** Older
  policies closed a dataset on `sensitivity:restricted`; current ones ignore
  it. So `mb check` (`access.sensitivity_tag_retired`, required), the api
  build's `model_domains` stage and the api start (`catalog/datasets.json`)
  each refuse a `sensitivity:` tag, and `mb access policies sync` lists every
  dataset still carrying one. Syncing the policies with `mb check` skipped
  cannot then open such a dataset to `viewer` silently.
- **A restricted model stays out of other domains' datasets through a build
  gate.** The api build's `model_domains` stage, run in the project's jobs
  image, compiles the project's own models offline (`dbt compile
--no-introspect` on a stand-in profile, every warehouse route closed) and
  runs `project.domain_exposure`, the module `mb check` runs. Its inputs are
  the compiled manifest, `access/domains.yml`, `access/policies` and
  `semantic/`. A node's restricted domains travel along dbt's `depends_on`
  and every relation its compiled SQL reads, so a relation name built in
  Jinja, a macro that returns one, `var()` and `source()` inside
  `{% if execute %}` all travel. It fails closed: a dataset model whose
  `table_name` resolves to no node, a compiled relation that resolves to no
  node and compiled SQL that does not parse are refused
  (`domains.unresolved_model`, `domains.unresolved_relation`). Every AML
  `@sql` fragment of a served model or dataset is parsed the same way, and one
  reading another domain's restricted relation, or naming one anywhere in its
  text, a string included, is `domains.restricted_exposed`.
  The build stops on any refusal, so a dataset never serves a restricted
  model's data to another domain's readers even with `mb check` skipped.
- **One resolver decides what SQL reads.** `project/sql_reads.py`, which the
  domains check, the build stage and the runner's model authority import,
  walks sqlglot scopes. It refuses, as `domains.unresolved_relation`:
  - a table function other than `range`, `generate_series` and `unnest`, the
    one harmless list, and any of those three with a schema or catalog in
    front (`marts.range(1)`), because a user macro of that name in the marts
    file would shadow the built-in and read a table. The list assumes no user
    macro or function takes an unqualified harmless name;
  - by name, wherever it appears, in a FROM clause or a scalar position, a
    function that runs SQL or reads a table named in a string: DuckDB `query`
    and `query_table`, Postgres `query_to_xml`, `table_to_xml`,
    `cursor_to_xml` and the rest of the `*_to_xml` family, `dblink*`, the
    text search functions `ts_stat` and `ts_rewrite`, which run their query
    argument, and the `tablefunc` extension's `crosstab*` and `connectby`.
    `tablefunc` is trusted, so a warehouse database owner can create it with
    no superuser. A Docker-backed security test
    (`sql_runner_catalogue_security_test.py`) creates every trusted extension
    the pinned Postgres ships in a scratch database. It lists every built-in
    or extension function that takes a query-like text, a schema name, a
    `regclass` or a `refcursor`, and every extension function that takes a
    text and returns rows, since extension arguments are often unnamed. It
    fails on any that is neither refused nor reviewed there as unable to read
    rows, so an upgrade that adds one stops until it is triaged. Untrusted
    extensions need a superuser, which no warehouse role is;
  - by name, any `read_*` file reader;
  - an unqualified name that no CTE of its own scope defines, so a CTE of
    another scope cannot shadow a model the search path would read. A lateral
    subquery over an outer alias reads no relation and is not refused. Names
    match as the warehouse matches them: Postgres folds an unquoted name to
    lower case and keeps a quoted one, DuckDB ignores case, and a CTE used as
    a semi or anti join source is no relation.
    Known limits: package models are not compiled, so a package's own relation
    reads travel only through `depends_on`; a read in a pre- or post-hook and a
    relation a macro reaches only at run time through `run_query` are not seen;
    a function the resolver has never heard of that reads a relation from a
    scalar position (not a table function, not on the refused names) is not
    seen; the build compiles on a stand-in target (`compile`, a nil
    `MB_RUN_ID`, the build's environment and clock), so any Jinja whose value
    differs between that compile and the run can compile to a harmless read and
    run a restricted one: `target.name`, `flags.WHICH`, the run time
    (`run_started_at`, `modules.datetime`), `invocation_id`, `--vars` passed
    only at run, an `env_var()` whose value differs between the jobs image's
    build environment and the runner's, and a `ref()` in a branch not taken at
    compile, which records no `depends_on` edge (`execute` is the same in
    compile and run and is not one of them); `mb check` compiles on DuckDB while
    the build compiles on the project's warehouse, so a Postgres project can
    first see a refusal at `mb build`; and the transform job does not yet recheck the run's own
    compiled manifest before publish; and moving a model or dataset out of a
    restricted domain is an edit to `transform/` or `semantic/`, listed by
    `domains.changed` and reviewed through the CODEOWNERS paths
    `access/domains.yml` and `_groups.yml`. Each of these is a deliberate edit
    to the project, which the reviewed pull request sees.
- **The api will not start beside an older Cerbos.** Cerbos serves the
  policies of its own image: `stack/project/cerbos.Dockerfile` puts them in
  `/config/policies` in the image's read-only root, and compose mounts nothing
  there. A volume would be carried over to the recreated container with the old
  policies, and an image mount does not start again after the Docker daemon
  restarts, which leaves the api without decisions. The upstream image declares
  `/policies` a volume, so compose covers it with an empty read-only tmpfs
  instead of an anonymous volume. A container from before 0.1 still mounts
  `/policies`, which compose would carry over: `mb dev up` removes it with its
  anonymous volumes first (`stack/tests/cerbos_restart_test.py`), and the
  deploy guides tell operators to remove or recreate it once by hand. At start the api asks it to decide a synthetic
  dataset in a restricted domain (`mb_start_probe`) for `viewer` and, with
  anonymous access on, for the anonymous roles, and stops with
  `domains.policies_outdated` unless both are denied. A Cerbos image built
  from older policies, or a project rule that opens every restricted domain to
  `viewer`, stops the start instead of opening a restricted domain. Only
  compose's `restart: true` reruns the probe, so a Cerbos container replaced
  outside a compose `up`, by hand or by a tool that redeploys one service, is
  not rechecked until the api restarts.
- Labels (`label:<name>` tags, `docs/decisions/labels.md`) are display
  metadata and never open or close a dataset. `catalog/datasets.json` leaves
  them out, the api's loader leaves them out again, and the authorizer drops
  every well-formed `label:` tag from any resource's `tags` before it asks
  Cerbos. No shipped rule reads a tag, so a sensitivity-word label closes
  nothing and dropping a label changes no decision. The Python filter that
  writes the catalog (`project/labels.access_tags`) drops every label the same
  way. A malformed `label:`
  spelling stays in `tags` for a project's own rules. `labels_security_test.ts`
  proves a label never opens a dataset for `viewer` or `<domain>_viewer`, never
  closes one, never stands in for a domain, and that the catalog's decisions
  stay unchanged.
- The label store and its routes. `catalog_label` holds each label's name,
  description, `applies_when`, colour and template, copied from `labels.yml`
  in the sync transaction: `jobs_rw` inserts and deletes rows, `api_rw` only
  selects, and every sync replaces the whole table, so a removed label leaves
  no row. `GET /api/v1/labels`, `GET /api/v1/labels/{name}`, the `labels`
  filter of search and the MCP tools `list_labels` and `get_label` read it. A
  count or a named resource is decided by the rule that already shows that
  resource: the catalog's visibility for a catalog node, Cerbos `view` for a
  page, `run` for an action, `read` for a record type, the authorized source
  for an alert rule, and the syncs read's dataset and ops rule for a sync.
  Each read writes one `catalog` audit row (`labels` or `label:<name>`); the
  REST routes and the MCP tools read the running syncs the same way, so a
  label read can also write the syncs read's `sync_list` audit row. A
  label the caller may not see anything under is still listed with its
  description and a zero count, and an undeclared name answers like a missing
  one. The text of `labels.yml`, the description and `applies_when` of every
  label, is therefore readable by every caller who may call the route,
  including an anonymous demo caller: it must hold no secret or private
  detail, and the managed block tells agents so.
- Model folder READMEs. `catalog_model_folder` holds the `README.md` of each
  dbt model folder and its first paragraph, copied in the sync transaction:
  `jobs_rw` inserts and deletes rows, `api_rw` only selects, and every sync
  replaces the whole table. The catalog job reads a README only inside the dbt
  project, follows no link and refuses one over 32 KiB. `GET
/api/v1/catalog/models/folders` shows a folder's README and summary only for
  a folder that holds a model whose file the caller may see, the same rule
  that places the model, so a folder of hidden models shows nothing.
  `catalog-models_security_test.ts` proves it. The web app renders the README
  through the catalog's Markdown renderer, which drops raw HTML and images;
  the API serves the file as written, HTML comments included. A relative
  link in a README renders as text, never as an in-app link.
  A parent folder's README is shown to anyone who sees a model below it, and
  on the anonymous demo where model paths are shown, so the managed block
  tells agents a README holds no secret, not even in an HTML comment, and
  does not describe folders some readers may not see. A README in a folder whose name the table's CHECK
  refuses is left out and counted as a warning, so it never fails the sync.
- Reports are snapshotted into `catalog/reports.json` in the api image at
  `mb build`. `report_catalog.py` takes each report's audience, owner and label
  from its nearest `_meta.yaml`, and its datasets and metrics from literal
  report declarations. The root-owned 0644 file preserves the audience as an
  access input; a security test fails if the example report audiences change
  or disappear from the snapshot.
  Description, icon, tags and endorsement are display metadata, never access
  inputs. Report image URLs must be absolute HTTPS URLs in both `mb check`
  and the strict snapshot schema. The catalog loader never fetches them.
- The api reads `catalog/reports.json` once at start and refuses startup if
  it is missing or malformed. It never rebuilds it from project files.
  Cerbos decides `view` from each report's audience, owner and datasets.
  The report service decides visibility once per request, in batches of 50.
  Catalog, lineage and search use that service's report allowlist alongside
  `VISIBLE`, before reference limits, ranking, recursion and walk limits.
  Both returned edge endpoints must pass. Hidden report starts look missing;
  hidden reports add no names, references, edges or list counts. They can
  contribute only to lineage's documented `hidden_count`. A failed decision
  refuses the whole request with 503.
- `GET /api/v1/reports/{path}/preview?theme=light|dark` charges the principal's
  query quota before reading. Verified input, cross-site and other early
  refusals pay that quota before their audit write too. The first overflow in a
  database window writes `rate_limited` (429); later overflows return 429
  without a row. The counter identifies that first overflow atomically,
  including concurrent calls. It checks report `view` and dataset `query` for
  every declared dataset using the caller's full principal before any preview
  lookup, outside a transaction. Any dataset refusal returns
  `preview_not_found`. It serves only the first audience role the caller
  currently holds, even for an admin, and writes `role:<name>` in audit
  `reason`. The row's run must name the api's current git SHA. A missing role,
  report, row or matching SHA returns the same `preview_not_found` 404. A PNG
  signature or SHA-256 mismatch also returns that refusal and logs only report,
  role and theme. A separate two-connection pool with statement, client and
  connection deadlines reads PNGs without queuing behind credential checks or
  rate counts. Each process budgets 64 MiB for retained PNGs, an eighth of its
  512 MiB memory limit. Before a read it reserves the column's 5 MiB limit, then
  shrinks to the actual PNG size; refusals retain nothing. Reservations last
  until response finish, socket close or request abort. Excess reservations
  return 503 with `Retry-After`. PNGs stream in 64 KiB chunks without a full
  response copy. Each admitted response has a ten-second deadline that destroys
  only its own socket. A cancelled request retains its reservation until pending
  database work settles, so its PNG cannot overlap a newly admitted response. No
  server-wide socket timeout affects MCP streams. Responses carry
  `X-Request-Id`, `image/png`, `private, no-store` and `nosniff`. Person
  requests refuse a sent `Sec-Fetch-Site` other than `same-origin` or `none`, or
  a foreign `Origin`, through the shared `sameOrigin` middleware. GET and HEAD
  write `audit_event`, including credential and input refusals; other methods
  write no preview view event. Unknown paths are kept only as digests. A removed
  person's refusal keeps their real id and browser channel. Unverified refusals
  use `unverified-preview`, including junk credentials, with at most 60 rows per
  trusted address (IPv6 /64) and 300 across all addresses per rolling minute.
  Over either limit no row is written and the existing response is preserved,
  including an API-key failure limit's 429. Only a verified principal or refusal
  identity is exempt from those anonymous limits; verified refusals pay the
  principal quota. Failed counts or audit writes refuse the answer with 503. A
  preview is rendered for one role; the API's Cerbos `query` check on every
  declared dataset is the authorization guarantee when serving it. `mb check` is
  a second layer that refuses principal-dependent resourcePolicy and rolePolicy
  dataset conditions, including wildcard rules and imported roles and variables,
  deny rules, role conditions it cannot classify as monotonic, and dataset
  principalPolicy rules, unless `reports.previews` is false in stack.yml.
  Positive role membership and existential predicates are compatible with
  previews, including the shipped dynamic `domain_reader`. Adding a role cannot
  remove an allow from these conditions. Git-based policy changes invalidate old
  renders through the SHA check. A passed render batch removes previews for
  reports and roles that are gone. The endpoint never renders or queries
  warehouse data; the rendering job's queries must use the query service and its
  audit path.
- Report definitions return JSON `{path, html}`, never executable HTML at
  the api origin. Only snapshot paths enter the file map under `semantic/apps`;
  a request never constructs a filename. Traversal and backslashes are refused.
  Symlinks, non-files and missing files fail closed. Confinement relies on the
  image being immutable. Each report call writes one audit row with action
  `view` and resource kind `report`, refused calls included. Authorization,
  file-read and audit failures answer 503. Report access grants no dataset
  access: metadata references are filtered to visible datasets, and queries
  retain dataset authorization. The definition HTML itself names its datasets
  and metrics to the report's audience. This disclosure is accepted.
  Tests: `apps/api/src/services/reports_security_test.ts` and
  `apps/cli/tests/dev/report_catalog_security_test.py`.
- One database role per container. `api_rw` on the auth tables, and on the
  catalog (`catalog_node`, `catalog_edge`, `catalog_sync`) by select alone:
  the catalog job writes the graph, so no request can plant a node, an edge or
  a dataset list, which decides who sees a node. `api_rw` and `jobs_rw`
  insert into `embedding_usage` by column and never update or delete it;
  neither writes its `at` or `id`, and the sequence is theirs by usage alone.
  `catalog_node.synced_at` is the database's clock too, set by a default and
  a trigger, and `jobs_rw` holds no column grant on it. `audit_writer` and
  `warehouse` hold nothing on these four tables.
- `audit_writer` may only insert into `audit_event` and cannot read it back
  (no `RETURNING`); `api_rw` only selects `audit_event`, for the admin's audit
  view. `api_rw` holds select, insert, update and delete on `query_rate`,
  because a count is an upsert and old windows are swept; no other role holds
  anything on it. No role but `migrator` owns a table.
- `audit_event` carries `session_id`, the browser session that approved a
  CLI or MCP token (the token's `sid`), so a query traces back to a sign-in.
  It is text and not a foreign key: the log outlives the session.
- An audit row's error is a safe category such as engine_error, never raw
  engine or dependency text. authorize_security_test.ts and
  query-evidence_security_test.ts assert that raw text is absent.
- The audit and rate-limit calls run on pools with a 5 s statement
  deadline, so a locked table or a stalled server refuses the request and
  does not hold it.
- Better Auth's per-address counts are one upsert into `rate_limit` (Postgres's
  clock, one statement, so concurrent requests cannot pass a stale read), on a
  pool of its own with a deadline (`rateLimitPool`, made with `deadlinedPool`),
  never the pool that checks tokens: a flood of anonymous requests fills the
  count pool and is refused with 503 after the deadline, and a token check
  still answers. Anonymous preview refusals also reach this pool and, up to
  their per-address and global limits, the audit pool and `audit_event` table.
  Junk credentials get the same limits; only verified callers are exempt. A count
  that fails answers 503 with `Retry-After`; the request is never let through
  uncounted. The log names the database error and not
  the request, since the key holds the client's address. A failed sweep of old
  rows is logged and the request, already counted, goes on.
- `oauth_revocation` is the one table `api_rw` may insert into by column
  (`user_id`, `client_id`, `session_id`) and never update or delete:
  `revoked_at` is the database's clock, so a revocation cannot be back-dated.
  `api_rw` may delete a consent, only in the revoke transaction. The revoke,
  the audit read and the revocation check run on the deadlined pool (5 s per
  statement); a failure fails closed, and a revoke that times out rolls back
  whole.
- The audit read (`GET /api/v1/admin/audit`) takes an allowlist of filters,
  pages by a (time, id) cursor with a capped page size, and writes its own
  decision and result rows. Those rows name the allowlisted filters and count
  the others; what a caller typed is never recorded.
- The catalog reads (`apps/api/src/services/catalog.ts`, `lineage.ts`,
  `freshness.ts`) answer `get_metric`, `get_dataset`, `get_term` and
  `trace_lineage` from `catalog_node`, `catalog_edge`, `catalog_sync` and
  `run_step`. They run as `api_rw` with select only, in one read-only
  repeatable-read transaction per request, on the deadlined pool. A database
  failure, or a statement that runs past 5 s, refuses the request with 503,
  and so does any other failure, with a `deny` audit row whose reason is
  `internal`.
- Every statement that returns a node holds the one literal predicate
  `VISIBLE`. A node passes when it shares a dataset with the list
  `visibleDatasets` decided for this request, when it is a term file with no
  datasets, or when it is a template library item. The predicate uses `&&`,
  never `<@`, so a node with no datasets is hidden from everyone. A metric,
  dataset or relationship node also needs its own dataset to be allowed. An
  edge is answered only when both its ends are visible, and a walk goes
  through visible nodes only.
- The api trusts `template:` ids as public library provenance. Only bundled
  package resources loaded through `metrics_book.templates.library` mint
  them. Project files and checkout markers never select the library. Editable
  core callers may explicitly supply a trusted `core_checkout`, never project
  or request data. AML model membership seeds every dimension. Propagation
  preserves and unions seeds; reports retain their declared datasets locally,
  and reports and terms never widen upstream membership. Bundled relationships
  retain template-prefixed dataset contexts and the own-dataset join rule.
  Test: `stack/runner/tests/catalog/catalog_library_security_test.py`.
- A relationship (`get_dataset`'s `relationships`) is visible only when its
  own dataset is allowed, and is left out whole when either field it joins,
  or the model of either, is one the caller cannot see. Never half of one is
  shown, a hidden field's name appears nowhere in the answer, and the 200
  relationship limit counts only those the caller sees. The `joins` edges
  widen visibility: through them the relationship's dataset reaches both
  fields, their models and everything upstream of them in lineage. The
  catalog job bounds that: `downstream_datasets` refuses a relationship
  unless each field it joins has exactly one model container and that model is
  listed by the relationship's own dataset (a `contains` edge from the dataset
  to the model, as AML's `models` list). A model no dataset lists is refused
  too. This keeps a relationship from showing one dataset's models, or what is
  upstream of them, to another. A walk
  skips `joins` edges and does not start at a relationship, so lineage never
  reaches one and `trace_lineage` on a relationship id answers as for a
  missing node.
- Metric links: `built_from` joins two metrics of one dataset; `mentions` may
  cross datasets. Links count only when written literally as `[[key]]`.
  Metric keys are unique in the project. Every surface that
  returns a metric's text redacts a link to a metric the caller cannot see to
  "another metric"; the four relation lists read through `VISIBLE` on the
  neighbour in both directions, with no count; search text and embeddings
  name only same-dataset labels. Lineage walks, summaries, search provenance
  and dataset propagation skip both kinds. Tests: `catalog_security_test.ts`
  and `metric_links_security_test.py`.
- Metric descriptions are Markdown from the repository, which a template or
  third-party skill may write. `mb check` refuses raw HTML, images and links
  whose scheme is not http, https or mailto, or a relative `#` anchor, using
  a CommonMark tokenizer. This check covers metric descriptions only; dataset,
  term, dimension and report descriptions are not checked.
  Every renderer treats the text as untrusted anyway: raw HTML off, schemes
  allowlisted; the CLI escapes through `display.py` `cell()`.
  Term prose, code spans and tables use the shared prose tokeniser through REST
  and MCP alike. It removes whole hidden metric keys, including after a
  backslash and inside kind-prefixed forms, with the model and field exceptions
  described at B1. Visible keys stay intact in any case,
  and a public template key does not authorize a private project's key. Hidden
  keys are read internally only to remove them. Residuals: HTML entities such
  as `&#109;argin` are not decoded for redaction; a project's own author writes
  them in reviewed git. A common-word key can replace ordinary prose and
  break a link target that contains it. `search_text.py` indexes plain keys,
  so a search can confirm that a visible term mentions a hidden key.
  The shared web renderer drops HTML and images, sanitizes URLs, and resolves
  metric and field keys independently of Markdown link definitions. External
  links, including `mailto:`, show their host or destination and an
  external-link mark and carry `rel="noreferrer noopener"`.
- Project source links are an explicit `source_repository` opt-in in reviewed
  `stack.yml`. Existing audited lineage reads may return one link for the
  requested project dbt model or a requested dbt column's containing model.
  It requires a signed-in person, a catalog stamp matching the deployed commit
  and describe permission for every dataset attached to the model. Anonymous,
  impersonated, service and restricted render principals receive no link.
  The destination is GitHub's fixed HTTPS host, a validated owner/repository
  and exact commit, and a validated project-relative SQL path. The API never
  fetches GitHub. GitHub decides repository access.
- The audited model SQL route serves bounded, catalog-published dbt manifest
  text for one model. Private publication defaults off. The project must opt in
  to raw SQL and opt in separately for compiled SQL. The compiled option also
  requires reviewed per-model metadata. For either view, the catalog verifies
  the model and its ancestors by exact literal `ref()` and `source()`
  substitution and by checking that SQL references only declared relations.
  Private model authors review source literals before opting in. Code is
  stripped from publication if it contains a known secret. The API requires
  all contributor datasets to be visible for describe and explicitly free of
  row rules in both the deployment and catalog. The current deployed commit
  must match the published catalog commit. Impersonation, service, preview and
  export principals receive no model SQL. Anonymous SQL requires both the
  validated, byte-matched sample deployment and a sample publication row.
  The route marks responses no-store. SQL text stays out of catalog listings,
  search, MCP, exports, static assets, logs and backup data.
- The audited model tests route (`/api/v1/catalog/models/{name}/tests`)
  serves a model's dbt tests and their results at two levels, decided per
  request and recorded with the read in `audit_event`. Anyone who sees the
  model in the catalog sees each test, its severity, its status in the latest
  and served builds and its history. Failure counts, dbt's message and the
  test's arguments, such as `accepted_values` lists, and dbt's id for the
  test, which holds its arguments, need what the model profile and preview
  need: describe and query on every contributing dataset (ancestors
  included), no row rules in the deployment or the catalog, and no PII flag
  on the model. The datasets come from `catalog_model_test_scope`, which the
  catalog sync writes for every tested model, read only from the current
  passed sync at the API's git SHA; when the model also has a preview
  published with the served build, its scope is added and the union decides.
  A test reads more than its model, such as a relationships test's target,
  so its own details also need describe and query, with no row rules, on
  every dataset of its own scope (`catalog_dbt_test.datasets`, the union of
  every node in its manifest `depends_on.nodes` with ancestors). Seeing the
  target in the catalog is not enough. A test whose dependencies the catalog
  could not name has no scope and stays at status, and so does a singular
  test: nothing proves the fields its SQL reads safe.
  Each test's description is documentation and is shown with the test at
  every level, as a column's is. A yml `description` is stored whatever
  `publish_model_sql` says, and backups keep it with the catalog. A singular
  test's leading Jinja comment is part of its SQL, so the runner stores it as
  the description only where SQL publication is on (`publish_model_sql` or
  the public demo); with it off the API and the screen never hold it
  (`drop_unpublished_comments`). Secrets are redacted from both, and the
  author keeps data values out of them. A test's SQL (`code`) follows the model SQL route below: the
  project's opt-in, the proof of literal SQL with manifest-bound `ref()` and
  `source()` in a private project, compiled code only for a reviewed test, a
  signed-in person outside MCP, every required dataset (the tested model's
  and each dependency's scope) describable with no row rules in the
  deployment or the catalog, and the current catalog at the deployed commit.
  The API also keeps back a published SQL whose words name a hidden,
  restricted, PII or lineage-flagged column, a PII model, or a column whose
  policy tag is masked for the reader, as it keeps back a test's arguments.
  Raw tables and raw columns count too: a SQL that calls `source()` is
  checked against every raw column it names, whichever table holds it, and
  the runner publishes none over a source marked PII or hidden. A column
  name of more than one word is looked for anywhere in the text. As on the
  model SQL route, the literals in a published SQL need `describe` only: the
  project's opt-in is what publishes them. Every other test gets details only when the manifest
  positively proves its whole read set (`model_authority.py`
  `trusted_test`): it is dbt's own `unique`, `not_null`, `accepted_values`
  or `relationships` in namespace null or `dbt`; it runs only stock macros,
  of package `dbt` or the installed adapter's own package
  `dbt_<metadata.adapter_type>` (pinned code from dbt Labs or the adapter's
  maintainers, never the root project or another package), and no macro
  outside those is named `test_<name>`,
  `get_where_subquery`, `get_test_sql`, `get_limit_subquery_sql`,
  `get_limit_sql`, `get_create_sql`, `should_store_failures` or `statement`,
  any of those dispatched (`*__<name>`), or `materialization_test_*`; its
  config has no `where`, `count(*)` as `fail_calc`, no `sql_header`,
  `materialized: test`, a numeric `limit` or none, failures not stored,
  `warn_if` and `error_if` absent or a comparison of the count with a number
  in ASCII digits and spaces (pinned dbt renders both as SQL, and an
  explicit null renders as the text `None`, not as dbt's default), and for
  `accepted_values` `quote: true` with every value a string or number whose
  text has no `'`, no `\` and no control character (pinned dbt-adapters
  renders each value as `'{{ value }}'` unescaped, so a quote ends the
  literal and a backslash escapes the closing quote on BigQuery and
  Snowflake), and no `{` or `(` either: pinned dbt-core renders every test
  kwarg again at compile time, list entries included, and wraps an implicit
  `var()`, `ref()`, `env_var()`, `source()` or `doc()` call in `{{ }}`, so
  the manifest text does not prove the literal the SQL gets; its kwargs are
  only those the built-in's macro takes (`model` and `column_name`, plus
  `values` and `quote` for `accepted_values`, `to` and `field` for
  `relationships`), `model` is the `{{ get_where_subquery(ref('<model>')) }}`
  dbt writes for the test's own model, `to` holds no Jinja inside its call,
  and no other kwarg holds a `{` or an implicit call; its effective column (the top-level
  `column_name`, or the `column_name` kwarg when that is null) is exactly
  one catalog column of the model, matched case-folded, with no hidden
  flag, no `pii` flag that no `pii` tag stands for, and no policy tag masked
  for the reader, spelled in the catalog as a simple ASCII identifier too (a
  KELVIN SIGN column that folds to `k` stays opaque), and both spellings are a simple ASCII identifier
  (`[A-Za-z_][A-Za-z0-9_]*`): dbt never renders `column_name`, the
  built-ins write `{{ column_name }}` and `{{ field }}` into the SQL as they
  are, and the catalog keeps any column name the warehouse has, so a column
  named `id <= (select count(*) from secret) or id is null and id` would
  count another table; a quoted column (`quote: true`) stays opaque too; a
  relationships `to` is a `ref()` or `source()` dbt resolved into one
  dependency with a scope, with no `ref()` keyword argument except a
  version literal under either name, `v=` or `version=`: an unquoted
  integer, or a single- or double-quoted string of `[A-Za-z0-9_]` (dbt
  renders `to` as Jinja, so any other keyword argument is an expression),
  and `field` a simple ASCII identifier and a visible catalog column of it;
  every node in its `depends_on.nodes` has a scope; and every one of those
  nodes, sources and models alike, has a manifest `relation_name` of at most
  three dot-separated parts, each a simple ASCII identifier or a part in the
  quotes of the manifest's `metadata.adapter_type` with no quote, backtick,
  backslash or control character inside (`warehouses/dbt_identifiers.py`,
  `relation_in_target`): double quotes on `duckdb`, `postgres`,
  `redshift` and `snowflake`, backticks with no dot inside on `bigquery`
  (BigQuery splits a quoted part at its dots), backticks on `databricks`
  and `spark`, and plain parts only on any other adapter or none, since a
  part quoted in another dialect is not one identifier there. dbt renders
  `{{ model }}` and a relationships `to` as the node's relation, each part
  pasted as written when its quoting is off and wrapped in quotes without
  escaping when it is on, so a source's `database` such as
  `probe"."raw"."customers" where exists (select 1 from "probe"."main"."secret" where v > 2) --`,
  or a model's database, schema or alias, would read a table outside
  `depends_on`, one bit per test; a missing `relation_name` stays opaque.
  Every one of those nodes, the tested model included, is also in the
  warehouse's own database, the dbt target's (`database` on Snowflake,
  `project` on BigQuery, and `dbname` on Postgres).
  For a DuckDB target with a build file path, the stem of the file name
  supplies the eligible catalog when `database` is absent. An in-memory
  target uses `memory` (`warehouses/__init__.py`, `dbt_target_database`).
  The tested model's own database does not establish eligibility. A model with
  `config(database='hr-project')` and its sources there would otherwise
  read another project. Both its manifest `database` and the first part of
  a three-part `relation_name`, which must spell the field exactly, are
  compared with the quote state kept, as the adapter resolves names
  (`warehouses/dbt_identifiers.py`, `relation_in_target`). DuckDB folds ASCII
  capitals because its catalog names ignore case. Snowflake resolves an unquoted name to
  uppercase and takes a quoted one exactly, so `"analytics"` is not
  `ANALYTICS`. Rule 10 interprets the configured Snowflake database as the
  unquoted identifier the adapter validates, with `$` permitted after the
  first character in both the configured name and an unquoted relation part.
  For example, `analytics$db` resolves to `ANALYTICS$DB`, while the quoted
  relation part `"analytics$db"` names a different database. Postgres folds
  an unquoted name to lowercase and connects to its dbname exactly.
  BigQuery and every other adapter compare exactly
  (Unicode folding would make `straße` and `STRASSE` one). On BigQuery or
  Snowflake a source naming another project as its database would read a
  same-named table there. A model id two or more manifest nodes share, the
  versions of one model (`orders.v1` and `orders.v2` are both
  `dbt_model:orders`) or same-named models of two packages, gets no model
  scope, no test scope and no preview, profile or published-SQL scope, nor
  does anything downstream of it (`shared_model_ids`, applied in
  `model_dataset_scope`, which every one of them reads): one scope would
  otherwise stand for versions that read different datasets. Known limit:
  a versioned model shows test status only, until scopes are keyed by
  `unique_id`. The API holds no relation names or databases: the runner
  alone decides this, and the API trusts it through the stored rule
  version. A project's own
  generic test, a package test and a singular test can read a PII column no
  argument names, so they answer at status with an opaque id. The API also
  holds back `accepted_values` with `quote` present and not true (an
  explicit null included) or a value that leaves its quotes or holds Jinja,
  a built-in with an argument its macro does not take or one holding Jinja
  or an implicit call, a test whose column, attested column or
  relationships `field` is not a simple ASCII identifier, and a
  relationships test whose `to` and `field` name no column the catalog
  holds, even when a scope is stored. A trusted test stores its attested
  column (`catalog_dbt_test.effective_column`) and the rule version that
  trusted it (`scope_rule`, migration 0084); the API shows details only for
  the current version (`TEST_SCOPE_RULE`, 10) and an attested column the caller
  sees and that is not PII. Scopes stored before the rule had a version are
  rule 1 and answer at status until the next sync, which the bumped catalog
  input hash forces, rewrites them.
  A model without a stored scope, such as one with a hidden ancestor, answers
  at status, and `details_reason` says why: `anonymous`, `no_scope` or
  `access`. `details_reason` is shown only to readers who can see the model,
  it names no datasets, and an answer that lists no tests gives none. A
  result's count and message are shown only when its run built the git SHA of
  the catalog sync that stored the scope. A test on a PII column, or whose
  arguments name a PII column or model, keeps them back from everyone. A
  tagged column is decided per reader instead (spec 2026-11-28, decision 5):
  the details show only to a reader who may unmask every policy tag on the
  column the test reads, the attested column, a column an argument names or a
  model it names; one tag masked, `deny`, unfit or with no `policy_tag` node
  keeps them at status. Only the tags of the columns the answer would show are
  decided, once, and the decision is recorded with the read in `audit_event`.
  A `pii` flag that no `pii` tag stands for, as in a project that declares no
  `pii` tag, keeps the old withholding, and so does a flag on a model. A
  `to` and `field` pair, in any test, is checked as the column it points to;
  on a raw table (`source()`) that is its raw column,
  `raw_column:<schema>.<table>.<column>`, like a model column: PII keeps the
  details back and hidden leaves the test out. The catalog sync writes
  those flags onto raw columns from the source's column meta in the dbt
  manifest, matched case-folded (`dbt.py` `_mark_private_raw_columns`):
  `pii` for any column `private_metadata` calls private (a `pii` or
  `hidden` flag, a sensitivity above internal, or a private source), and
  `hidden` too when the column's or the source's meta sets it. The sync also gives no scope to a
  test whose arguments name a private column of a source it reads. Below
  that level a test's id is an opaque HMAC of dbt's id under a key derived
  from `AUTH_SECRET`, so a reader cannot confirm a guessed value. A test on a
  column the caller cannot see is left out with its results, and so is one
  whose argument, or a whole identifier in one, names a model or column the
  caller cannot see, or a raw table (a `source()`) the caller cannot see or
  the catalog does not hold. Models and columns are matched without case,
  after Unicode NFC normalisation and in any script, in argument strings and
  keys, among the model's columns and those of every model an argument names.
  A name is folded as NFC, upper, lower, NFC again, under the ICU root
  collation (`und-x-icu`), so a libc-collated database cannot miss a final
  sigma or a dotted capital I. Only Postgres folds names, on both sides of
  each comparison, since JavaScript's lowercasing differs for some letters. Anonymous visitors reach
  it only on the public demo and get statuses only, since test results are
  never synthetic. Service, impersonated, alert test, preview and export
  principals receive not found, and a model the caller cannot see answers
  like a missing one. Bench runs are left out. The route marks responses
  no-store.
- The model directory can show a safe project-relative SQL path from the
  published dbt manifest to people with describe permission for every
  dataset attached to that model. The same rule applies to anonymous
  visitors only when the deployment has passed the public sample
  configuration check. Restricted render, impersonated and service principals
  receive no path. A path carries no repository permission.
- A hidden metric, term, dataset or node answers with the same `notFound()`
  bytes as a missing one, after the same Cerbos call and the same audit
  write. An ambiguous name lists only the candidates the caller can see.
- Freshness answers only the run id and start time of the newest passed
  publish or rollback, for the whole project. It returns nothing else from
  `run_step`.
- Each catalog request writes one `audit_event` row, refused requests
  included. The row holds `describe`, `catalog`, the node id or
  `(invalid name) <sha256>`, the decision and the rows. A request whose row
  cannot be written is refused with 503.
- `GET /api/v1/catalog/tree` lists up to 5000 nodes the caller may see in
  one request: metrics by domain, datasets and terms. It filters with
  `VISIBLE` and the report allowlist, the same literal as search and
  `get_metric`, and `catalog_security_test.ts` fails if it drifts. It also
  leaves out AML-hidden nodes and the uninstalled template library.
  - Term entries include their kind, aliases, field type, a summary capped at
    240 characters after redaction, definition path, model pointer and visible
    dataset diagrams. Each term carries at most 16 aliases, each capped at 120
    characters after redaction. Full term text is returned only by the term
    read, not the tree. The whole tree is bounded by `TREE_LIMIT` (5000 nodes),
    not a serialized byte cap: names, labels, paths, bridge edges and diagram
    arrays have no independent response byte limit. Their size still depends
    on the catalog committed in reviewed git.
  - Diagram membership starts at dataset nodes, groups their containment edges
    by model once, and joins each listed field's one indexed model lookup to
    that map. The 4900-field sample fixture returned 4902 containment rows in
    4904 index probes, versus about 24 million edge visits before. Three
    `EXPLAIN ANALYZE` runs had a median of 26.4 ms, versus 991 ms before, on the
    worktree's Postgres. This is a sample measurement, not a latency guarantee;
    catalog size and model sharing still affect work and intermediate arrays.
    The same 5 s statement deadline applies to this read.
  - A metric whose own dataset is hidden is absent, however many visible
    datasets reach it.
  - Each request makes one visibility decision and writes one `audit_event`
    row (resource `catalog:tree`), allowed or refused. Cerbos, audit or
    Postgres failing answers 503, never a shorter tree.
  - Past 5000 nodes the answer sets `truncated: true` and never says how many
    it left out.
  - Tags shape the tree but grant nothing: a malformed tag moves a node to
    "No domain" and never hides it or fails the request.
  - Test: `apps/api/src/services/catalog-tree_security_test.ts`.
- `GET /api/v1/catalog/models/folders` and `GET /api/v1/catalog/models` list
  dbt models one folder at a time, from `MODELS_STATEMENT` in
  `catalog-models-sql.ts`.
  - A model is placed in a folder only when the caller passes `canReadPaths`
    and may describe every dataset it feeds (`can_describe_all`), the rule the
    tree applies to a model's file. A model the caller sees but cannot place
    appears only in `unplaced_count`, never by name, path or folder.
  - Build and test fields (last build, last run, test counts) need
    `mayReadModelData`. Without it they are null.
  - Only a generic test with no arguments, on the model or on a column that
    is visible and not AML-hidden, is counted. A test with arguments is never
    counted, so no argument can name a column or model the caller cannot see.
  - Bench runs are left out of the last run and of every build time.
  - AML-hidden models and metrics are left out, and `metric_count` counts only
    metrics the caller sees.
  - Each request writes one `audit_event` row, `describe` on `catalog:models`.
  - Anonymous visitors reach both routes only on the public demo, under
    `allowAnonymousModelPaths`, and see only its datasets. Non-GET methods
    answer 401.
  - Impersonation reads place no model, so an impersonated session sees
    counts only.
  - Tests: `apps/api/src/services/catalog-models_security_test.ts` and
    `apps/api/src/auth/anonymous_security_test.ts`.
- Tests: `apps/api/src/services/catalog_security_test.ts`, which covers:
  - every role, against the real Cerbos image;
  - hidden answering the same as missing;
  - a metric used across datasets, and walks and summaries that must not go
    through a hidden node;
  - the predicate in every statement;
  - a relationship against every role: of a dataset the caller may not
    describe, with a hidden field at one end, and carrying a dataset it only
    reaches;
  - failing closed on Cerbos, on the database, on a lock and on the audit
    log.

  `apps/api/src/services/catalog.test.ts` reads the service's own SQL as
  `api_rw`, so a narrowed grant fails.

- Search uses one read-only repeatable-read snapshot on the deadlined pool.
  Its literal SQL filters dataset and report permissions inside the query,
  before ranking, candidate pools and limits. Authorization happens before
  any provider call. Only visible, searchable candidates with matching-model
  embeddings make the question eligible for embedding. Success audits mode,
  fallback reason and row count; failure audits the refusal reason. Billed
  usage is recorded after the snapshot is released, failed searches included,
  so billing needs no second pool slot while the snapshot holds one.
  A database, usage-recording or audit failure refuses the answer with 503.
  MCP and REST call these same services, with no adapter SQL, access decisions
  or audit writes. Test: `apps/api/src/services/search_security_test.ts`;
  the REST authorization matrix and MCP tools security tests cover the adapters.
- SQL takes parameters. semgrep refuses SQL built by concatenation.

Tests: the authorization matrix (every tool and route, every role, allowed
and refused), the database roles' grants
(`apps/api/src/db/grants_security_test.ts`), the service layer against the
real Cerbos image (`apps/api/src/access/authorize_security_test.ts`), the list
of visible datasets against it for every role, 123 datasets in three batches,
a repeated name, a slow and a stopped Cerbos
(`apps/api/src/services/visibility_security_test.ts`), the not-found refusals'
byte equality (`apps/api/src/services/query.test.ts`), the AML reader's
refused escapes (`apps/cli/tests/semantic_rules/test_aml.py`).

### B3: the api and anfra (`query`)

Martin approved one rule 12 exception on 4 November 2026.
anfra's entrypoint renders its warehouse reader credential from the environment
into `/run/anfra_credentials/data_sources.yml`, mode 0600, on a 1 MiB tmpfs
owned by uid 1000 with mode 0700 that only anfra mounts.
The rendered file holds only the selected reader credential, never another
process variable such as PGPASSWORD or a warehouse owner's credential.
From anfra 0.25.0 the file is a template: anfra replaces `${NAME}` in any value
with its own environment variable, or one from `.env` at the repo's root, and
turns `$${` into `${`. The renderer refuses a credential holding `${`
(`value=environment_reference`), the template grammar admits no brace, and the
anfra image's `.dockerignore` keeps every `.env` out of `/repo`. The runner's
`write_data_sources` and `write_credentialed_data_source`, which write every
other file the runner serves (the served file, the template and the image's
baked file), refuse any value holding `${` with
`data_source_environment_reference`, naming the field and never the value.
`mb check`'s own staging (`stage()` and `dialect.py`) writes stand-in
constants and database paths the core picks, which may lie under the checkout;
that container has no network and holds no secret. So no value the runner
writes there can name another variable. Since 0.25.0 a writer of `/data/anfra_config/data_sources.yml` also
reads anfra's environment, `PGPASSWORD` included; only the worker uid can
write there, under `refuse_unsafe_serving_directory`. Nothing here proves that
anfra leaves a bare `$NAME` alone: the probe proves only `${NAME}`.
Only paired WAREHOUSE_<NAME>_READER_CREDENTIALS_JSON and
WAREHOUSE_<NAME>_READER_PRIVATE_KEY names can supply it.
Any read of this file is a read of the reader's credential.
The entrypoint unsets that variable before starting anfra and its sidecars.
Compose builds extract anfra's pinned sidecars from an empty project offline and
copy root-owned executables into the read-only image. Repository state and logs
use a private non-executable tmpfs under the anfra home.
Under the env provider, and with host-injected Infisical values, the credential
remains in the container configuration.
Docker gives that original environment to each health process every 15 seconds,
and docker inspect exposes it. Unsetting it in the entrypoint cannot erase that
configuration. Sops decrypts inside the container instead.
A cloud warehouse start under Infisical or env is refused because no launcher
injects the value into anfra's container.
A host with swap can write tmpfs pages to swap.
The renderer scrubs Google, Snowflake, AWS, SF and Azure environment families,
including sidecar overrides, in every letter case. SF and Azure names are not
reader defaults today. Removing them limits accidental ambient credentials
and future client defaults. Unrelated anfra controls and proxy overrides remain.
This scrub covers shell identifiers. Bash 5 retains inherited non-identifiers
such as `AWS_KEY.ID`; Bash 3.2 refuses startup when unset encounters one.
We accept that difference because the pinned clients read fixed shell-identifier
names, and no client reads these non-identifiers today. This is not an empty
environment boundary. A new client or default-name change must recheck that
assumption or replace enumeration with a clean environment allowlist.
From anfra 0.25.1, anfra's DuckDB opens every `duckdb` data source with
`allow_community_extensions=false`, and DuckDB refuses SQL that sets it back
while the database is open (the probe's `community_extensions_off`). A
community extension such as shellfs would let SQL run commands as anfra's
user. The served views need only `parquet`, `icu` and `core_functions`,
which are linked into anfra's DuckDB, so no data source the runner
writes names `allow_community_extensions`, and none may
(`docs/decisions/anfra/upgrade_0_25_1.md`). Before 0.25.1 the setting was on;
what kept a community extension out was anfra's internal networks, with no
route to `community-extensions.duckdb.org`, and the fact that only compiled AQL
from reviewed AML reaches anfra (rule 4).
Each image allow-lists only the semantic files it reads. Anfra runs with
`--no-apps` and admits AML in every letter case plus `metric_tree.schema.json`.
Jobs admits lowercase AML, HTML and `_meta.yaml` under `apps/`,
`metric_tree/**/metric_tree.yml` and the root `metric_values.yml`, selected by
`definition_paths.json`. Golden queries and the project metric-tree schema have
no runtime jobs reader and are excluded. The API admits only HTML
under `semantic/apps/`. Each re-include excludes immediate children with `/*`.
Direct `/**/*` exclusions cover descendants of hidden and generated semantic folders.
They hold with `MatchesOrParentMatches` and BuildKit's `MatchesUsingParentResults`,
which carries parent match state and can skip later folder exclusions.
The `/*` rules match newline names even when an earlier wildcard prevents Go's
trailing `**` prefix fast path. Folder exclusions cover deeper descendants directly.
A directory named `x.yml` or `a.html` cannot admit arbitrary files.
Asset generation requires the jobs semantic section's anchors and refuses
outside rules whose normalized first component is semantic, dot, dot-dot or
contains a glob or backslash, except approved global exclusions.
It trims whitespace after a negation bang before normalizing the path.
It also refuses unsupported globs and non-ASCII characters in `semantic_files`.
Exclusion components in `semantic_excluded_components` and `ANFRA_EXCLUDES` must match `[A-Za-z0-9_.*-]+`.
The source project folder must contain exactly the api, jobs, anfra, cerbos and
postgres Dockerfile ignore files. Asset generation checks source bytes and all
generated ignore text for printable ASCII plus LF, with no backslash.
Shipped copies can be repaired by regeneration; `--check` reports their drift.
The context test reader splits only on LF and drops one trailing CR per line.
It recognizes comments before trimming and uses Docker's whitespace set,
including after a negation bang.
Every image context excludes `.git` at every depth, including under `terms/`,
`access/policies/`, the Postgres init directory and encrypted-file-shaped folders.
The template ships no `.anfra` config; development staging creates its own.
Hidden semantic paths, generated folders, `.anfra`, `.env*` and `*.key` stay excluded.
Arbitrary JSON, including `semantic/sa.json`, and development scripts are excluded.
Anfra [0.18.0's repo format](https://github.com/holistics/anfra/blob/v0.18.0/shared/repoformat/repoformat.go)
compares AML suffixes without letter case; `--no-apps` serves only definitions.
Allowed formats can still contain secrets. Reviewed definitions remain required.
After scrubbing, it exports `SNOWFLAKE_DISABLE_PLATFORM_DETECTION=true`.
The [0.18.0 manifest](https://github.com/holistics/anfra/blob/v0.18.0/manifest.yml)
pins canal-query `query-v2.23.0`. The matching Linux arm64 release's embedded
Go build metadata records `github.com/snowflakedb/gosnowflake/v2 v2.2.0`
(`h1:zm0fhoAknhZ+DZ9crMGbIrTxFZhS2yVlPbJ6EqjyWdE=`).
The [release Dockerfile](https://github.com/holistics/anfra/blob/v0.18.0/Dockerfile)
packages those same Linux release binaries.
That driver's [platform detection](https://github.com/snowflakedb/gosnowflake/blob/v2.2.0/platform_detection.go)
probes AWS, Azure and GCP metadata unless the flag is true.
Its [authentication path](https://github.com/snowflakedb/gosnowflake/blob/v2.2.0/auth.go)
requests detected platforms before authentication, including key-pair login.
The inherited flag and sidecar overrides are scrubbed before the fixed export.
No image was pulled or executed to establish this source evidence.
Both scripts use privileged Bash to ignore BASH_ENV and imported functions.
The renderer refuses non-regular metadata, unsafe template grammar and mismatched
reader keys. Perl and its core Fcntl module are present in the pinned image.
The renderer runs Perl in taint mode to ignore its startup controls. It opens
metadata with O_NOFOLLOW and O_NONBLOCK and checks that exact
descriptor with fstat before a bounded copy. A buffered FIFO is refused too.
Concurrent uid 1001 edits can still change source bytes during copying; the
completed private snapshot must pass the reader whitelist and fixed grammar.
Connection changes take effect after anfra restarts and renders again.
The disk-backed `anfra_config` volume still holds no credential value.
`test_anfra_config_holds_no_password_and_only_serving_workers_write_it` still
holds and is not loosened.

After engine execution and before a successful result audit, the API inserts
compiled SQL under its server-generated audit request_id. The caller supplies
neither. Answers, app logs, stored query results and audit carry only sql_hash.
An insert failure refuses the answer with 503 and one failed result categorized
query_evidence_unavailable, without repeating engine work. The database's
262144-byte constraint answers 400 query_sql_too_large after execution.
Database errors are discarded because their details can quote the SQL row.
A denied query reaches neither engine nor trace store. Trace and result audit
use separate pools with no shared transaction: a trace can remain after a
failed result audit. Statistics count only successful result rows.

The existing public `/health` reads cached `anfra: {ok: boolean}`. A background
poll makes an allowlisted status call at startup and every five seconds. Each
probe is bounded to five seconds, and refreshes never overlap. Shutdown stops
the poll. A timeout or transport failure retains the last healthy answer for
at most 15 seconds. An
explicit unhealthy answer or non-transport probe error is confirmed once after
250 ms. Only a healthy confirmation clears it; an unhealthy answer or any
confirming error fails closed. Missing healthy answers or healthy
answers older than 15 seconds fail closed. Public requests never contact anfra.
The database is checked within the existing health timeout; its only projection
is `database: {ok: boolean}`. Either failure answers 503. The container healthcheck
reads the database boolean so an anfra outage does not prevent api startup or
mark the api process unhealthy.
No engine version or upstream failure detail is public. Gatus uses this API
projection and needs no query-network access or authenticated engine route.
The response also publishes the API version, git_sha and overall ok. These
are the existing public expectations in app.test.ts, not engine details.

anfra 0.18.0 nests health in `server.state` and includes a repository id and
log path in `core.status`. The engine parses that shape but still projects only
the readiness boolean publicly. Its sidecar sockets use a private directory
under the existing bounded `/tmp` tmpfs. This adds no network listener or mount.

Anfra 0.24.0 runs the embedded anfra-canal query process (canal is still v1.1.1) over a private Unix
socket. All serving paths set ANFRA_QUERY_CACHE_ENABLED=0: no result store,
canal-lake process or cache sweep can retain rows across requests or mart switches.
The cache switch is reserved against project secret declarations.
The API adds only the baked project's week start after admitting caller input.
JSON, streaming and CSV share the validating row parser and retain raw values.
Semantic dates require a valid calendar date or the SDK annotations example's
day-start timestamp shape; other values refuse. Readers format and compare
by semantic type. An API-owned date_grain hint comes from admitted query
context and stays in the existing owner-scoped column metadata for later pages.
It is not a caller setting. Datetime values remain encoded as answered.
No route, network or grant is added.

Anfra 0.24.0 adds no core operation, process, listener or cache change.
The parsers drop its new query column `expression` and `models` and dataset
`relationships`, so caller AQL is not echoed and masking never trusts
anfra's own account of what a measure reads over the compiled plan. `apps.plugins` affects only anfra's own app page,
which no route proxies (`docs/decisions/anfra/upgrade_0_24.md`).
It describes an unaliased model field as a model field, not ad hoc, so the
catalog path decides its tags; the plan's mart-column tags still union in, so a
miss there is not an unmasked column, and a security test holds the unaliased
form.

Crossing: semantic queries, on behalf of a principal Cerbos allowed.

| Outbound path                                                   | Control and limit                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| canal-query through the relay to the optional warehouse gateway | The closed query binary is why a proxy exists. Only canal-query gets HTTP_PROXY and HTTPS_PROXY through ANFRA_CANAL_QUERY_ENV_. The secret-free gateway is isolated from query and reads config read-only. It allows CONNECT to listed public hosts on port 443, checks every DNS answer and dials the checked address. Plain HTTP, metadata, private addresses and compose service addresses are refused. |

- Base anfra joins only internal `query` and `warehouse`. The cloud overlay
  adds internal `warehouse_relay`, with no published port or direct route out.
- Anfra serve exposes every command, according to `anfra serve --help`.
  The reviewer measured unauthenticated core.show, core.validate and core.ingest.
  These bypass Cerbos and audit_event, violating rules 4 and 5.
  In anfra 0.22, canal query uses a private Unix socket with no TCP listener.
  A peer on anfra's network reaches only anfra's API listener on 7878.
- The gateway and anfra share no network. This boundary holds on any kernel.
  Anfra and the relay share internal warehouse_relay. The relay and gateway share
  internal warehouse_gateway. The relay has no egress, warehouse or data network.
  It forwards bytes with a fixed socat command and holds no credential or mount.
  Its 32-child cap exceeds the gateway's 16 tunnels. The gateway answers a coded
  refusal directly; through canal-query an agent reads only "...: Forbidden"
  in a 422 query_failed response.
  Two routes remain, each needing a bug reachable by bytes: the relay's forwarding,
  from the gateway or any listed host; and canal-query's proxy, HTTP or TLS client,
  from a compromised gateway. The relay and gateway copy tunnel bytes unchanged.
  Gateway compromise alone cannot connect to anfra's API listener.
- Landlock was removed after the reviewer got HTTP 200 through MSG_FASTOPEN
  from a confined process on kernel 7.0.12. The upstream
  [Fast Open fix](https://github.com/torvalds/linux/commit/33cb713db0161b54f04fe830e062c9e102c29a04)
  was absent there. [MPTCP is outside its TCP rules by design](https://github.com/torvalds/linux/commit/854277e2cc8c75dc3c216c82e72523258fcf65b9).
  No Landlock ABI or Linux 6.7 requirement remains.
- Under gateway code execution the allowlist lives in that compromised process.
  Egress hosts, jobs' egress interface and host bridge addresses are reachable.
  The reviewer measured ICMP replies and ECONNREFUSED from four host bridges;
  host listeners bound to 0.0.0.0 are in reach. The gateway can carry what it sees:
  account and user names and opaque TLS bytes. The gateway's listener binds only
  its internal interface. mb check compares its script bytes and the whole overlay
  with the shipped assets. There is no gateway-to-anfra exception.
- Base anfra binds all interfaces on warehouse, so postgres is an unauthenticated
  peer by configuration. The reviewer measured HTTP 200 from a stand-in postgres
  network namespace. This is an existing base exposure.

- The metric-values GET reads the visible metric through the catalog and
  runs one query through the query service, with Cerbos and `audit_event`
  decision and result rows. It refuses truncated pages. Before building
  series it refuses when `(members + 2) * buckets > 20_000`, including
  formats that draw only the current and comparison lines. JSON and CSV keep
  anfra's numeric text; only change, share and drawing use floating point.
  SVG and PNG use the shared chart option at 960 by 480. PNG rasterization
  uses a fixed font, no system fonts and a fixed 2x scale, producing
  1920 by 960 pixels. The rendered response uses the held-answer budget below.
- anfra is on `query` only: no published port, no route out.
- `apps/api/src/semantic/engine.ts` is the only code that talks to anfra.
  It passes `show`, `query` (AQL only),
  `query.compile`, `lineage`, `search`, `validate`, `status` and `version`,
  each with a closed list of body keys (no `page`), and nothing else.
  `ingest`, `query.export` (no row cap, and an unauthenticated download
  link) and raw SQL never reach anfra. semgrep refuses an import of
  `@holistics/anfra-sdk` or `openapi-fetch` anywhere else under `apps/`.
- It rebuilds every request from the operation and body, so no caller
  cookie, `Origin` or token reaches anfra; it follows no redirect, sets a
  timeout and a row cap (1,000 rows unless asked for up to 50,000), and
  rate limits per principal. anfra's own `/mcp` is never exposed. Since
  2026-12-06 (the maintainer: "We should never hide errors otherwise the
  agent will not know how to solve it") anfra returns its causes
  (`ANFRA_HIDE_ERROR_CAUSES=0`) and the api passes its message, code and
  diagnostics to the caller as `detail`, through one redaction function
  (`apps/api/src/semantic/engine-errors.ts`): paths, addresses, hosts, ports,
  database users, roles and names, connection strings, secret names and
  values, row-rule values the api added (as written, as SQL literals and as
  JSON), and on any error other than a compile or input refusal every stored
  value: a double-quoted value up to the last double quote on its line, a
  single-quoted literal, a number, DuckDB's line repeating the text it could
  not read, and any free word that is not the engine's own (its error class,
  SQLSTATE and what failed) or a field or function name in the caller's AQL.
  A literal the caller sent is echoed only whole, only outside a list (a list
  of guesses is an oracle), and never under row rules; a value counts as
  sent only from the caller's own dataset, AQL and input, never from anfra's
  body, which also holds the row rules. anfra's refusals are classified only
  by its own shape: on AQL compiler v2, which the core serves, status 422,
  `query_invalid`, and a message anchored at `compile AQL for dataset ...:
Relationship not found`; on the legacy compiler, status 500,
  `internal_server_error`, and a message anchored at
  `compile AQL for dataset ...: rpc aql.compile_to_sql error`. So a data
  source error quoting a stored value that holds anfra's words is never read
  as `unrelated_dimensions`, and `query_invalid` is a compile refusal that read
  no row (2026-12-08). `AnfraError` keeps anfra's fields,
  diagnostics and the withheld values private and its JSON names none.
  Boundary (2026-12-06): under row rules caller AQL and query input may not
  call a passthrough (`sql_*`, `agg_*`, `ai_*`), anywhere in a filter,
  breakdown or measure: Postgres ran one on rows a rule on a joined model
  excluded, and its error, or its result alone, answered for them. The query
  service refuses it with `403 row_scoped_passthrough` after Cerbos and
  before anfra, audited, for every route that reads data
  (`query-engine-errors_security_test.ts`, DuckDB and Postgres, rules on the
  queried and on a joined model).
  Boundary (2026-12-06, security review): typed AQL raised errors the same
  way. Under a rule on a joined model's non-key column, Postgres ran the
  caller's `1 / case(when: lines.customer_type == 'QZVIP', then: 0, else: 1)

  > 0`on the order lines scan before the join applying the rule, so`division by zero`, or a bare failure, answered whether a line outside the
rule held the guess. Postgres also orders a scan's own conditions by cost,
so a rule on the queried model gives no order either. Under any row rule,
caller AQL and the code fields of query input may now hold only field and
metric references, literals, comparisons, the operator words on an
explicit list (`and`, `or`, `not`, `in`, `is`, `between`, and `like`and`ilike` only with a string literal pattern holding no backslash, since
Postgres raised "LIKE pattern must not end with escape character" on the
lines scan before the rule's join), structured filter operators on an
explicit list (pattern operators only with values holding no backslash),
the pipe and the functions that cannot raise on a stored value
(`ROW_SAFE_FUNCTIONS`in`apps/api/src/semantic/row-scoped-aql.ts`: the
aggregates, which run after the rules limit their rows, the date grains,
the metric modifiers, `interval`up to 1000 years summed over the whole
request,`case`and`coalesce`). `matches`, regular expressions,
arithmetic, casts, comments and every other function or operator word are
refused with
`403 row_scoped_expression` after Cerbos and before anfra, audited
(`query-caller-sql_security_test.ts`, DuckDB and Postgres). Hiding the
error would not do: success or failure alone answers. Under a row rule no
AQL that computes runs, whoever wrote it: a page's or report's AQL in git
reaches the query service as a caller's does and is scanned the same way,
with the reader's input; a computation belongs in a governed metric or a
dbt model (`query-row-scoped-sources_security_test.ts`). An exemption for
page AQL was tried and removed on 6 December 2026: the row-plan proof
refused the same computation anyway, so it added a boundary and gained
nothing.
Residual: a definition in git that computes (a division, a cast) may still
fail on a row outside the caller's rules, and the caller can shape when it
is evaluated: `case(when: <guess>, then: <governed raising field>, ...)`
evaluates it only on rows matching the guess, so its failure answers one
yes or no about rows outside the rules for each such definition. Keep
definitions that can raise out of row-ruled datasets, or make them safe
(`safe_divide`, `try_cast`).
The open demo sees the same redacted detail. REST, MCP, `mb`(in`details.engine`) and the SPA show only that detail; `audit_event`and the
api's log record the error code, never anfra's message.`engine-errors_security_test.ts`proves each rule on anfra's own error
texts and`query-engine-errors_security_test.ts`on the shared test anfra;`compose_security_test.py`pins the setting and that proof. Residual: a
stored value made only of the engine's own words or of the caller's field
and function names, or a kind of infrastructure the rules do not name,
would pass until a rule is added. The engine's words include type and
parser words such as`money`, `inet`, `oid`, `struct`, `expected`and`xml`, and a number after `sqlstate` is kept, so a stored value made only
  > of such words or digits would pass too; a project's own definition in git may
  > still call a passthrough under row rules, reviewed.

- Each query streams once into Postgres and answers a page, default 100 rows,
  at most 1,000. Subsequent pages and the streamed CSV read that stored run,
  so neither reruns anfra across unordered rows or a warehouse publish.
  Storage caps are 256 MiB per result and principal and 2 GiB per deployment;
  access expires at 24 hours with hourly cleanup. CSV bearer links last
  15 minutes. B2 describes eviction and reauthorization on every read.
- Queries through 10,000 rows use one JSON request with `page_size`.
  Larger limits use one unpaged `/core.query` execution with
  `Accept: application/x-ndjson`, avoiding repeated queries over unordered
  results or across a publish; a resent stream supplies rows from one
  execution only. The stream derives its allowed body keys
  from the query allowlist without `page_size`; `page` stays refused.
  It validates at most the requested rows, never more than 50,000, and
  aborts as soon as that cap is reached. Truncated results set `has_more`
  and report elapsed time with no server timing steps.
- At most `ANFRA_QUERIES_IN_FLIGHT` `/core.query` calls run in flight in the
  process, shared by JSON and streams across engine instances and across
  anfra processes. `mb sizing` sets it from the api's memory and anfra's
  processes: 2 at the 512 MiB floor, up to two page reads' anfra lanes (14
  on a 64 GB, 16-core host); unset it is 2. The api accepts 1 to 64 and
  refuses to start with a count its V8 heap cannot hold (60 MiB a build
  beside 139 MiB), so the bound stays within the api's memory limit. One
  page read sends at most 3 of its planned queries to anfra at once, or one
  per anfra process where there are more (`PAGE_READ_ANFRA_LANES`, its
  gate). Up to 8, or that gate where larger, run their own checks meanwhile
  (`PAGE_READ_LANES`) when the read stores none of its answers, 3 of them
  until its first query settles (`PAGE_READ_HEAD_START`); a read that
  stores any keeps to 3 in all (`PAGE_READ_STORING_LANES`), because a stored
  answer holds one of the 4 `QUERY_RESULT_CONNECTIONS` until it finishes and
  a kept answer replays outside the gate. A query waits at the gate within
  its own deadline and the read's. An alerts block's value queries are not
  gated: they pass admission like any query.
- anfra runs as `MB_HOST_ANFRA_PROCESSES` replicas of the one anfra service
  (one per core of its share, at most 8; `docs/decisions/anfra.md`, "One
  anfra process per core"). Every replica has the same image, hardening,
  networks and mounts, so the boundary is unchanged: only the api reaches
  them, on the internal `query` network. The api resolves ANFRA_URL's host,
  which Docker's DNS answers with one address per replica, and sends each
  call to one of those addresses with ANFRA_URL's scheme, port and path
  (`anfra-processes.ts`; the lookup is `resolveEvery` in `engine.ts`). A host given as an address or `localhost` is never
  resolved. The address comes only from that resolver, never from a request;
  the allowlist, admission, Cerbos and audit run before an address is chosen.
  A target names a replica only from that answer; any other falls back to
  one of its addresses. A call goes to a second replica only when the first
  refused the connection (ECONNREFUSED before any answer), so it read no
  byte, and only once; no warehouse ran it, so the retry budget below does
  not count it. A dropped connection, a broken answer or any failure after
  anfra may have read the call is never sent again by this path, and a call
  meant for one replica (its health check, its dataset load after a
  restart) is never moved (`anfra-processes_security_test.ts`).
  A query past the count waits within its own
  deadline; expiry before admission sends no request and answers 503
  `unavailable` with a retry suggestion. Other operations are not queued.
  A query or compile can be resent once after 500 `internal_server_error` or
  503 `sidecar_unavailable` (other codes, and a 500 whose visible message is
  anfra's "Relationship not found", are not resent), with the
  byte-identical admitted body inside the same deadline and, for a query, the
  same query slot. A streamed query can also be resent for either code in a
  failed end event before any rows are collected or rows or columns reach the
  caller, never after. HTTP and stream failures share the one retry.
  Evidence: on 24 November 2026 the Linux VM scale 1 Postgres previews failed
  1 of 2 runs with HTTP 200 and a sidecar reset in the stream end event before
  compilation, columns or rows.
  A process-wide token bucket caps retries at one per second with a burst of
  three. A SHA256 body memory suppresses retries for ten minutes after a
  second retriable failure, capped at 1024 entries with oldest eviction.
  Only the token bucket bounds a caller who varies the body; the memory bounds
  repeats of one refused body.
  Queries stream once into the store with a 256 MiB result cap. REST pages
  contain at most 1,000 rows and 2 MiB read from the store, serialized, or
  one row past it; MCP
  pages are at most 2 MiB serialized. Other JSON answers retain their transport caps. Stream lines
  cap at min(8 MiB, transport cap), checked before
  retaining another fragment. Only newly received bytes are scanned for
  newlines. Row batches are decoded once, cut before validation and never
  validated past the row cap. One deadline covers headers and the whole
  body, including time waiting for a query slot. Every exit aborts the
  request, releases the reader and frees any query slot. Complete
  streams require compilation, one header, a summary and successful
  termination; unknown, malformed or out-of-order events fail closed.
  Only documented progress events are ignored. All refusal responses use
  one error mapper, preserving code and request id without exposing anfra's
  raw message. JSON bodies are decoded incrementally, without retaining
  all chunks and a second concatenated buffer. Invalid JSON answers have
  only a generic error, with no parser message or cause quoting the body.
  A per-request budget of 250,000 JSON arrays and objects is checked before
  parsing. The 1,000,000 structural-token budget (opening containers, commas
  and colons outside strings) applies per JSON body or stream event, so
  wide results do not exhaust it across batches. These caps bound flat
  arrays and property tables before parsing.
- The held-answer budget is a counter in the api process sized against the
  container's 512 MiB limit. The 16 MiB main pool guards one page, charging
  twice each final Buffer, with an 8 MiB share per principal. Charges up to 64 KiB use a
  separate 2 MiB pool capped at 256 KiB per principal and fall back within
  the main-pool share when either cap is full.
  Refusals release completed buffers before auditing. Parallel MCP batches
  preserve every dropped id in a JSON-RPC error. Response audit rows carry
  the HTTP request id, dataset and AQL hash, with typed, bounded MCP ids.
- Every request is decided and written before it reaches anfra. The service
  layer (`apps/api/src/services/query.ts`) gives each request an id, counts
  it, asks Cerbos, and writes the decision row to `audit_event`, allow or
  deny; if that write fails, anfra is not called. After anfra answers, or
  fails, a second row under the same id holds the hashes, rows, bytes,
  duration and status. A query whose anfra call throws or never returns still
  has its decision row.
- Compiled SQL evidence stays out of the Postgres log through `log_error_verbosity=terse` and `log_min_error_statement=panic`. A person editing `compose.yml` on the VM by hand can undo these settings: `mb check` guards only the project's own copy.
- REST and MCP validate AQL with zod before service work. Blank, oversized
  or ill-formed text gets `invalid_input` (400 in REST). The query service also
  refuses ill-formed AQL as 400 `invalid_query` after its decision row, before
  anfra, when called directly. Successful queries return `sql_hash`, never
  executed SQL. The answer's `link` is `PUBLIC_BASE_URL`, the dataset name
  and the percent-encoded AQL. It carries the caller's AQL, which can hold filter
  values such as an email or an order id, and no result rows; it is null past
  2048 characters.

Tests: `apps/api/src/semantic/anfra-allowlist_security_test.ts` (every op not
listed is refused, any `lang` but `aql` is refused, an unlisted body key or
row limit is refused, a redirect is never followed, anfra receives no caller
header, JSON and stream byte caps, stream line and row caps, cancellation,
protocol completion and one deadline).
`date-values_security_test.ts` refuses non-midnight semantic dates in JSON and
NDJSON before a CSV sink receives them. Named-column and exact-width checks
ensure every date cell is validated. Stored pages reuse the same row validator;
`rest/query-results_security_test.ts` covers a malformed stored date.

#### Explicit column policy tags, 29 November 2026

Spec decision 1, rewritten by Martin on 29 November 2026. The boundary moves
from runtime resolution to the merge.

- **Masking relies on declared tags.** The runner's catalog sync, the sync
  catalog the API image carries and masking read only the tags a column's own
  YAML declares (`policy_tags` and `meta.pii` where `pii` is declared). Nothing
  inherits a tag through column lineage at runtime, so the runner, the image
  build and `mb check` read the same tags. A semantic field still takes the
  tags of the columns it references, and every tag of its mart when a
  reference cannot be resolved.
- **`mb check` at merge is the guard.** Masking is only as complete as the
  tags in git. The `policy_tags` check compiles the project offline and traces
  every model with sqlglot. It refuses a column whose lineage reaches a column
  carrying a tag unless it carries the tag or declassifies it with a reason
  (`policy_tags.lineage_untagged`), and a tagged column passing an untagged
  one through (`policy_tags.upstream_untagged`). It fails closed: a column it
  cannot trace takes every tag at or above each parent, undeclared columns of
  a parent without an enforced contract included; a relation outside
  `depends_on` reaches every tag; a model whose output columns it cannot name
  is refused on `*` until its contract is enforced. A snapshot or package
  model gives every tag above it.
- **The tracer is an allowlist, 29 November 2026.** Static lineage is never
  complete, so a column is traced only when every node of each select item on
  its path is one the tracer understands: a column, an alias, a literal, an
  operator, `CASE`, `CAST`, `COALESCE` or a function sqlglot types. Anything
  else is opaque and the column is unresolved: an untyped function (a UDF, a
  macro, `getvariable()`, `current_setting()`), a typed function reading the
  session, a positional column, a parameter, a whole row, a nested `*` or
  `COLUMNS()`. So is every column of a query where a relation's alias carries
  a column list (`from customers as c(a, b)`), which sqlglot reads by the
  physical names. Every outer select item that is not a bare column or `*`
  needs an explicit alias, or the model's columns cannot be named, because the
  warehouse names `email::varchar` from the expression. A model with a
  pre-hook or post-hook, or a project with an on-run hook, is untraced and
  takes every project tag on every column, contract or not, because a hook can
  write any value into it. Seeds, snapshots and package models are checked the
  same way: one with a hook of its own, from its config or dbt_project.yml, or
  under an on-run hook, has every column unresolved, and every column that
  reads it takes every project tag (wave 4c security L3). A project's own
  seed or snapshot is also refused on its own columns. A package hook is
  different: it runs SQL that may write any value into any relation, a served
  mart or a raw table included, without passing a project model, so marking
  the package node alone does not cover it (round 6 security M2). Every
  pre-hook, post-hook or on-run hook from a package is refused with
  `policy_tags.package_hook` and makes every project model untraced, in
  `mb check` and in the runtime `policy_tag_lineage` step alike, unless the
  core's allowlist (`apps/cli/src/metrics_book/project/package_hooks.py`)
  names the package at the revision `transform/package-lock.yml` pins and the
  hook's exact text, and nothing the hook runs can come from elsewhere (round
  7). Every macro the hook reaches, through calls and the `adapter.dispatch`
  targets dbt records in the manifest's `depends_on`, must belong to the
  package, dbt and its adapters, or dbt_utils at its pin. No other package or
  the project may define a macro named like one of them, or
  `<prefix>__<name>` for a name one of them dispatches. So a project
  `dispatch:` override of `dbt_project_evaluator` or `dbt`, with its own
  `default__get_node_values` or `default__type_boolean`, or a project macro
  that shadows dbt's `statement`, makes the hook unlisted. The allowlist holds only dbt_project_evaluator 1.4.1's graph
  inserts, which read dbt's parsed graph, not the warehouse, and write the
  package's own models; such a package model is still untraced and refused
  where a project model reads it. Without a readable lock every package hook
  counts as unlisted. Two project hooks are allowed: a `grant select on {{ this
}} to <role>`, and the `{{ start_profiling() }}` pre-hook `mb init` writes
  while the project's macro is byte for byte the one the core ships. A
  declassify across only `lower`, `upper`, `trim`, `cast` or `coalesce` of the
  tagged column is refused like a pass-through (`policy_tags.declassify_unchanged`).
- **What breaks it.** A merge that skips `mb check`, or a change to a model's
  SQL that ships without it, could serve a newly derived column in the clear.
  Rule 14 keeps production changes behind a reviewed pull request whose gate
  runs `mb check`, and the runtime safety net below denies such a column.
- **The runtime safety net, 29 November 2026.** The runner's catalog sync runs
  the same lineage check (`trace_lineage`, imported from the CLI package the
  runner already depends on), with every column the warehouse's dbt catalog
  reports added to its model, on the SQL the deployment compiled in its own
  dialect. Each column it refuses gets `policy_tags_lineage_untagged` and
  `policy_tags_lineage` (code, upstream column, suggestion). The flag is never
  a declared tag. Every data exit denies such a column to every caller,
  admins included, before any tag is decided: a query whose plan names the
  column or selects a star is refused with `policy_tags.lineage_untagged`
  before anfra runs; a stored answer, CSV or page export file read after a
  flag appears is refused, since the placement digest covers flags; previews
  and profiles withhold the column, at capture and at read, and list it under
  `withheld_fields` with its code, origin and suggestion; test details stay
  at status; a sync over it is refused with the same code, which migration
  0094 lets `sync_decide` record. A column only the warehouse reports that the
  check cannot trace takes every project tag, not only those above its model.
  Jobs writes the flags, and a record can turn a refusal into serving: a
  record with no flags, or `declares_tags` false, for a run that had none
  makes `catalog_unavailable` and `sync.snapshot_unavailable` serve with no
  run flags. So jobs_rw cannot insert, update or delete a record directly;
  it writes one only through `policy_tag_lineage_record` (migration 0097, a
  security definer), which accepts a running run whose session holds the
  exclusive build lock and the run's own lock, whose dbt build passed, that
  has no publish or rollback step and no record yet, and since migration
  0100 only from a transaction that names that run's `policy_tag_lineage`
  step (the transaction-local `metrics_book.step` setting the step sets
  beside the call). SQL cannot see which code calls it, so this binds the
  record to the step's own declaration, not to its code: other code in the
  runner's session could still set the setting. A compromised runner
  session holding those locks can still write a false record for the run it
  is building; the catalog_node tags it already writes carry the same trust.
  A query matches flags
  by column name across marts, so it may deny a same-named column of another
  mart: over-denial is the safe failure. A disagreement with `mb check`
  (another dialect, more warehouse columns) can only add flags.
- **Flags exist before a generation is served, 29 November 2026.** The check
  runs as its own step, `policy_tag_lineage`, so a run is load, transform,
  policy tag lineage, publish, catalog. The step reads this run's own
  unpublished build (`dbt_catalog_environment(run_id=...)`) and the production
  manifest, and writes one `policy_tag_lineage` row and each flag to
  `policy_tag_lineage_flag`, keyed to the run, in one statement (migration
  0095: api_rw only reads, constraints on node id, tags and detail; jobs_rw
  reads and writes only through `policy_tag_lineage_record`, migration 0097). A failed step fails the run before publish; the previous
  generation keeps serving. Every exit reads the flags of the run it serves:
  queries, CSV and page exports, MCP, alerts, previews, profiles and test
  details read the served run's, a sync its `source_run_id`'s. None reads the
  catalog's copy, which the catalog sync writes after publish for display
  only, so the publish-to-catalog window is closed: a column flagged in a new
  generation is denied before its catalog sync runs, node or not. A served run
  with no lineage record, in a project that declares a tag (a `policy_tag`
  node or a record that says a column declares one), is refused with
  `catalog_unavailable` (503 `unavailable`), or `sync.snapshot_unavailable`.
  Previews and profiles read the served run's flags even for data captured
  from an earlier generation.
- **Declared tags move to the run, 29 November 2026.** The same step writes
  every raw and dbt column of the run's build, with the tags it declares and
  those its type cannot take, to `policy_tag_lineage_column` (migration 0095,
  same grants), resolved as the catalog sync resolves them. A query adds the
  served run's tags to the catalog's, and a sync adds its source run's to its
  git entry's, so a new column with a declared tag is masked from its first
  publish, not from its catalog sync. Both can only mask or refuse more: a
  run's tag that git publishes no mask for is denied. In a run whose record
  declares a tag, a query that reads a relation, by its own name or as the
  mart of an AML model (never by its SQL alias alone), with no recorded column
  is refused with `catalog_unavailable`, and a sync that reads a column with no
  record is refused with `sync.snapshot_unavailable`, its recorded refusal
  naming the column in `field` and the source run in `value` (migration
  0098). The query check is also
  per column: a column named through a recorded relation, an unqualified
  column no relation of the plan lists, and a column a star returns that no
  read relation lists are refused with `catalog_unavailable`, its `field` the
  relation and column, its `value` the runs in force. Previews, profiles and
  test details are captured by the catalog sync with the catalog's tags, so
  they have no window. The catalog keeps showing tags for display.
- **A switch that lands before its record, 29 November 2026 (wave 4c round
  5).** `warehouse.publish` and `warehouse.rollback` switch the served marts
  before the runner records the passed step that `SERVED_RUN` reads, and
  queries, MCP, CSV export and alerts take no read lock. So the runner first
  writes a `publish_intent` row (migration 0096; api_rw and jobs_rw only
  read it, and since migration 0100 jobs writes it only through the security
  definer `publish_intent_record`, which checks that the calling run is
  running and its session holds the exclusive build lock and the run's own
  lock, and refuses a target the run ledger does not hold) naming the run it
  is about to serve, and records the switch with the intent's time as its
  `started_at`. The definer refuses an intent time that is not later than the
  newest passed non-bench publish or rollback step (round 7), since such an
  intent would never be pending: a runner clock that steps backwards fails
  the publish instead of hiding the switch. It records the writing run in
  `requested_by`. A rollback whose target has no lineage record, in a project
  that declares a tag, is refused with `policy_tags.rollback_unrecorded`
  before any intent or switch. When the warehouse refuses a publish or
  rollback (`WarehouseRefusal`) and still serves what it served before, the
  runner removes that intent through `publish_intent_abandon` (same checks;
  only an intent this run wrote, never one another running run wrote, and
  never one the run recorded a switch for), so data exits do not stay
  refused until the next run; any doubt leaves it pending, which fails
  closed.
  An intent no passed publish or rollback step has started at or after is
  pending. While one is pending, every data exit masks and denies by the
  union of the served run's and each pending run's declared tags and flags
  (`runsInForce` in `apps/api/src/services/lineage-flags.ts`): queries, MCP,
  CSV and page exports, alerts, previews, profiles and test details. A
  pending run with no lineage record refuses with `catalog_unavailable`. A
  switch whose record fails stays pending, which fails closed, until a later
  publish or rollback resolves it. Previews and profiles also keep their
  build-lane read lock: they take the shared build lock as the first
  statement of their read-only transaction, and publish and rollback hold it
  exclusively from before the intent until the step is recorded, so no
  switch overlaps them.
- **A request in flight across a switch, 29 November 2026 (round 6).** A
  query reads its masking once, before anfra plans and runs it, so a switch
  that begins after that read could serve the new run under the old run's
  masks. Every exit that goes through anfra (queries, MCP, alerts, page
  exports, and the CSV of a stored answer, which only a confirmed query
  writes) therefore reads the runs in force (`RUNS_IN_FORCE`: the served run
  and the pending intents in one statement, one snapshot) before its masking,
  and reads them again when anfra's header arrives and once more after the
  last row, before the answer is kept. If the served step or any pending
  intent changed, the answer is refused with 503 `unavailable`
  (`catalog_unavailable`, `field` `run_id`, retry after 5 seconds) and
  nothing is kept. What is guaranteed: an answer is served only when no
  publish or rollback began between its masking read and the end of anfra's
  read, because every switch first commits an intent, which either stays
  pending or is resolved by a newer passed step, and either changes what the
  second read sees. A switch that begins after the last read cannot affect
  rows anfra has already read. Residual: the guarantee rests on the runner
  writing the intent before it switches; a warehouse switched by hand, outside
  the runner, is not seen.
- **One page or goals read shares its runs in force and tag decisions, 13
  December 2026.** The queries of one page or goals read, for the reader who
  opened it (its prepaid receipt and principal), share their reads instead of
  making them per query (`readRunsInForceOnce`, `readTagDecisions`). A query's
  masking reads the newest runs in force the read has seen; each answer is
  still confirmed on a read of `RUNS_IN_FORCE` that began after its header or
  last row arrived, and queries that ask while one such read runs share the
  next. Cerbos decides each tag once per read; a masked tag's policy is
  shared only under the placement digest of the catalog the query was masked
  by, and is read after that catalog, so no answer is masked under a policy
  older than the digest it is kept under. Each query still records only the
  tags it touched, and a malformed tag refuses only the query that names it.
  The guarantee above is unchanged. Residuals: a query that starts after a
  switch, before any confirming read has seen it, masks by the old runs and
  is refused retryably, so a publish refuses a few more queries than before.
  And, as before this change, the policy is a separate read from the
  digest's snapshot: a catalog sync that commits between them masks the
  answer under the newer policy while it is kept under the older digest. A
  stored answer is then refused by the next digest, unless the policy
  reverts exactly before it is replayed. Reading the policies in the
  digest's own snapshot closes this.
- **Residuals, 29 November 2026.** Three gaps stay open by decision. First, the
  check for Jinja that branches on production state is a heuristic: it strips
  `config()` blocks, reads project macros only, and does not see what
  `run_query` or `dbt_utils.get_column_values` return at build time. Nor does
  it see `adapter.dispatch` to an adapter macro as a production branch: the
  macro dbt dispatches to is chosen at compile time and may differ by target.
  The runtime safety net traces the SQL production compiled, so a branch the
  heuristic misses, dispatch included, is still checked after the build. Second, removing a tag in
  git is not a finding: a pull request that deletes `policy_tags: [pii]` from
  a source column and from every column below it passes `mb check` and serves
  the values unmasked. Review of the diff is the only guard, which is why the
  tag sits on every column of the path in the files. Third (round 7), project
  Jinja that writes at build time is not checked: a `run_query` or
  `statement` block in a model or project macro can run any SQL beside the
  build, an `update` of a served mart included, and nothing in `mb check` or
  the lineage trace reads it. The runtime safety net compares warehouse
  columns with traced outputs, so it sees a new column, not a changed value.
  Review of the project's own Jinja is the guard, as for the files above.
  The unrecorded-column check accepts a plan only when it is built from a
  closed set of node types, clauses and functions, and every column reference
  in it binds, as DuckDB and Postgres both bind it, to a column the lineage
  record lists (`bindPlan` in `apps/api/src/semantic/masked-plan.ts`,
  decision `docs/decisions/masking_binding.md`, 30 November 2026). Anything
  outside the set refuses, for every caller in a project that declares a tag:
  USING and NATURAL joins, WITH RECURSIVE, VALUES, row and field access, a
  column reference of more than two parts, a relation in a catalog or in a
  schema other than `marts`, a FROM item named `semi`, `anti`, `asof` or
  `positional`, a table function other than `unnest`, `generate_series`,
  `generate_subscripts`, `range` and the `json_each` family, a function off
  `BOUND_PLAN_FUNCTIONS`, an operator containing `#`, and `f(*)` other than
  `count(*)`. The record is
  read as a lower bound: a base relation, or a star of one, may hold a column
  its record lacks, so a name it does not list stops the search and refuses.
  Where the round 1 to 5 probes found a warehouse's own error keeping a name
  from an unrecorded column, the binder refuses the shape itself. Names are
  read exactly: a quoted name with a capital, a name case folding changes,
  two names that fold alike, a name over 63 bytes and a Unicode escape name
  refuse, since Postgres compares names by case and truncates them while
  DuckDB does neither. Two CTEs of one name, or a CTE named like one around
  it, refuse, and so does a subquery, CTE, aliased join or table function
  that names one output twice, which DuckDB renames to `name_1`. An
  unqualified name refuses when another source in its
  select may hold it, since DuckDB's SEMI and ANTI joins hide a source
  Postgres reads. A column list longer than its CTE, CTE reference, subquery
  or aliased join refuses, since DuckDB drops a CTE's extra names and binds
  them outward. A name a derived source lists beside a star that may hold
  it refuses, since DuckDB binds the first. Plans a warehouse
  refuses for reasons that bind no name elsewhere, such as a type error,
  may still pass the binder; they serve nothing. The binder models each
  warehouse's scopes: ON reads the join's inputs, a table function's
  arguments and a LATERAL subquery the FROM items before them, and a name that
  DuckDB alone would bind to an earlier FROM item (its implicit LATERAL)
  refuses. A qualified name that resolves to an enclosing select refuses when
  a select it passes may hold a column named like the qualifier, which DuckDB
  reads as a struct. A top-level star is checked against anfra's answer
  header: one star over a relation that may hold more, as many columns as the
  plan names and the record lists, each named output at its position and each
  star column one the record lists. A second such star refuses, and so does
  a star over a CTE, subquery or aliased join whose output holds such a
  star beside another column, so the one star left lists one relation's
  record. anfra 0.24.0's header carries the warehouse's own names: a
  70-character alias came back as 63 characters through Postgres and 70
  through DuckDB (30 November 2026). The check
  rests on two facts: the record holds only columns the warehouse held, and
  the binder accepts only what DuckDB 1.5.6 and Postgres 18.7 bind alike
  (probed in the decision), refusing every shape probes showed them to bind
  apart, or one of them to bind only because the other refuses it. The
  second is shown by probes, not proven. The first has one gap, the one
  precondition left: the lineage step
  falls back to a model's contract columns when `catalog.json` lacks the
  model (`_columns`, `stack/runner/src/metrics_book_runner/catalog/dbt.py`),
  and a publish-time column check (the decision's option B) must cover it.
  Residual: a column dropped from a served relation after its record, beside
  an unrecorded column of the same name in an enclosing select, could pass.
  Both need a write outside the build, which only the Jinja residual above or
  a change by hand makes. anfra 0.24.0 emits only qualified columns, joins on
  ON, CTEs and four functions, so no recorded plan changes.
- **Record growth, 29 November 2026 (wave 4c round 5).** Every chain run
  writes one `policy_tag_lineage_column` row per raw and dbt column of its
  build, one `policy_tag_lineage` row and one row per flag, and every publish
  or rollback one `publish_intent` row. Runs are not deleted and no retention
  job prunes these tables yet, and a query reads every recorded column of
  each run in force. Pruning records of runs that are neither served, pending
  nor a rollback target within backup retention is a follow-up; until then
  the tables grow by one row per column per run. The runs in force are read
  on every data request with one index probe per side however many intents
  and steps accumulate: an intent is compared with the newest passed publish
  or rollback step's time only (migration 0099, round 6 general L5).
- **Upgrade note, 29 November 2026.** Right after the upgrade that adds
  migrations 0095 to 0097, the served run predates the `policy_tag_lineage`
  step and has no record. A project that declares a policy tag then gets 503
  `unavailable` (`catalog_unavailable`) on every data exit, queries, MCP, CSV
  and page exports, alerts, previews, profiles and test details, and
  `sync.snapshot_unavailable` on every sync, until its next chain run records
  and publishes a generation. This fails closed by design. Run `mb run chain`
  right after deploying the upgrade. A project that declares no tag is not
  affected. In a project that declares a tag, a rollback to a generation
  from before the upgrade is refused with `policy_tags.rollback_unrecorded`
  (migration 0100), since serving it would refuse every exit again.
- **Marts served under a dbt alias, 9 December 2026.** publish serves a mart
  under its dbt alias, which AML's `table_name` and every compiled plan read,
  while the record names each column by its dbt model. Until migration 0119 a
  query on an aliased mart was refused as unrecorded. The step now keeps,
  beside each mart column, the relation publish serves it as
  (`policy_tag_lineage_column.relation`, written only through
  `policy_tag_lineage_record`), and a query resolves a plan's relation through
  the runs in force before the catalog: it is checked against and masked by
  that model's record, and the catalog's tags for the model are added, never
  replaced. A relation the runs in force serve as different models is refused.
  A run recorded before 0119 keeps no relation, so while one is in force every
  aliased relation counts as served under its own name too, and is refused
  when the two differ. Syncs name their model by dbt unique id and are
  unaffected.
- **The tool writes what the check asks.** `mb tags apply <tag> <column>
--downstream` and `--upstream` write the tag along the lineage, all or none,
  and list what they cannot trace under `needs_review` instead of writing it.

#### Kept answers, 2 December 2026

Spec: `docs/specs/2026-12-02-compile-each-query-once.md`, "Kept answers".
The api keeps a query's answer as anfra sent it, before masking
(`apps/api/src/services/query-answers.ts`), so a repeated query skips anfra.
This is the first store of warehouse rows in the api's memory.

- **What is kept.** The SQL anfra ran, its column header and its rows,
  unmasked. The key is the compiled SQL's key (dataset, AQL, the input with
  the row rules' filters joined, the served semantic source digest, the runs
  in force, the UTC day) and the row limit and byte cap the answer was read
  under. Each entry also names the mask set of the reader whose run filled
  it: the tags decided clear and masked, and the tag catalog's digest.
- **Every request is decided, audited and proved.** Cerbos decides the query
  and `audit_event` records it before the cache is read (rule 5). The
  row-plan and masking proofs run on the kept SQL for this reader, and the
  masking is decided on the kept header, as on a run.
- **Only the same mask set is served.** A kept answer serves a reader only
  when the mask set its own decisions produced equals the entry's.
  Otherwise anfra runs the query, and its answer replaces the entry. Rows
  are still masked for each reader on the way out, so a fault in the mask
  set comparison would still mask the rows the reader's own decisions mask.
- **A publish invalidates every entry.** The runs in force are in the key,
  so a publish or rollback changes it, and while a switch is pending nothing
  is kept. Each answer still reads the runs in force again after its header
  and before it is stored, as a run does.
- **What may be kept.** Only a run's answer, after its streamed SQL was
  proved and, for a governed query, equalled the SQL proved before it ran;
  and only one under an eighth of the budget, whole.
- **No clock read is replayed on a later day.** An answer replays without a
  compile through its UTC day, and compiled SQL is kept across days, only
  when the served semantic source qualifies (`calendar_replay_version`,
  `apps/cli/src/metrics_book/semantic_source.py`). The source qualifies only
  with functions on a list that read no clock (`cast`, `date_trunc`,
  `extract`, `greatest`, `least`, `nullif` and `round` among them) and no
  string that Postgres reads as the clock: 'now', 'today', 'tomorrow' or
  'yesterday' beside any character but a letter ('_now', 'today10:00')
  anywhere in SQL or AQL or in an AML string other than a name, type, format,
  label or description, two strings a line break joins, a Unicode escape, or
  an interpolated AML value. A clock
  read the warehouse makes at run time, such as a string joined with `||`
  and cast to a date, keeps its SQL, and the api never keeps its answer: the
  replay plan check refuses a cast to a date or time of anything but an
  absolute date and any such string (`planFunctionOffList`). Two exceptions
  hold no text to read as the clock. A cast to an interval of a whole count
  and at most one named unit: `INTERVAL '1' day` as DuckDB writes it,
  `INTERVAL '1 day'` as Postgres does. And anfra's week grain: a column cast
  to date in an expression that also takes `EXTRACT` of that same column,
  outside any subquery. `EXTRACT` binds no text column on DuckDB or Postgres,
  so that column is already a date or timestamp; the plan check reads syntax
  only, and the warehouse refuses `EXTRACT` of a text column at bind time.
  A timestamptz column cast to date reads the session's time zone, as its
  `EXTRACT` and `date_trunc` already did, so this keeps nothing new that
  depends on session state. Without the exception, no answer with a week in
  it was ever kept. DuckDB reads no spelled clock value. `semantic_source_clock_security_test.py` runs every
  spelling through each function on both warehouses, and
  `masked-plan-functions_security_test.ts` runs the same spellings through
  the replay plan check.
- **Bounds.** Per api process, in memory only, never on disk: 500 entries,
  32 MiB charged at eight bytes a character of the rows' JSON, and an hour
  from the run. No row is logged. The api's heap is the exposure: a process
  dump or a heap read is now a read of recent answers' rows, unmasked, as it
  already was of answers in flight.
- **No digest, nothing kept.** Without the served semantic source digest, a
  definition change could not change the key, so no answer is kept.
- **Accepted: a hit is faster.** As for the compiled SQL below, a caller can
  tell from the time whether a query with the same input ran within the
  hour. That is activity, never data. The body tells nothing more: a replay
  returns the run's own `timings`.
- **Kept rows sit beside answers in flight.** The cache's 32 MiB and each
  run's recording (at most an eighth of it) are not counted in the answer
  bytes held for answers in flight; together they stay within the api's
  memory limit, which the memory probe measures.

#### Kept answers by proved SQL and mask set, 11 December 2026

The kept answers above change in four ways. Every request is still decided by
Cerbos, written to `audit_event`, proved on the kept SQL and masked for its
reader before a row leaves; only anfra is skipped.

- **Rows are found through the proved SQL.** A request's key finds only a
  header: the SQL anfra ran and its columns. The reader's row-plan and
  masking proofs run on that SQL and its masking is decided on that header.
  Only then does a second key find rows: a SHA-256 over the proved SQL's
  hash, the runs in force, the UTC day, the row limit, the byte cap and the
  reader's mask set. A reader's row rules are compiled into its SQL, so
  another reader's rows are under another SQL and another key;
  `query-masking_security_test.ts` proves two readers with different row
  rule values each get only their own rows, on a run and on a hit. The rows
  key names no dataset or catalog: equal SQL reads equal rows because every
  dataset is read through the one warehouse connection anfra serves
  (rule 11). A second connection would put its identity in the key.
- **Each mask set keeps its own rows.** A reader whose mask set differs
  from an entry's no longer replaces it; the two are kept side by side, each
  under its own key. Rows are still kept unmasked and masked for each reader
  on the way out, so a fault in the mask set key would still mask what the
  reader's own decisions mask.
- **A day at most; a publish frees the old generation.** Every part of both
  keys changes with what changes the rows or the SQL: a publish or rollback
  (the runs in force), a catalog sync (the semantic source digest and the
  mask set's tag catalog), a new UTC day, a deploy (the process), and a
  reader's roles or attributes (its row filters and mask set). The hour
  becomes a day: it bounds how long unmasked rows of a generation nobody
  reads again sit in memory, for example after a publish that erased rows.
  `dropOtherRuns` frees an old generation's entries at once; the warm-up
  that follows this change calls it when a publish lands. Every entry is
  counted in the byte budget with its key, so nothing the cache holds sits
  outside it.
- **The budget grows with the api.** A third of the V8 heap left after the
  api's base and its anfra slots, never less than the 32 MiB kept before
  (`answerCacheBytes` in `engine.ts`); the anfra admission budget gives up
  what the cache grew past 32 MiB, so every slot's answer still fits. The
  api's memory comes from `mb sizing`. The memory probe measures the 512 MiB
  api, where the budget stays at 32 MiB.

#### Kept answers across a restart, 12 December 2026

Kept answers are also kept in Postgres (`kept_answer`,
`kept-answer-store.ts`), so the api after a restart or a deploy, and a second
api process, replays what one read while the same generation is served. Every
request is still decided by Cerbos, written to `audit_event`, proved on the
kept SQL and its masking decided on the kept header before a row is found;
only the warehouse run is skipped.

- **No tagged value at rest in the clear.** Memory keeps rows unmasked; this
  table keeps them already masked for one mask set, and only for a mask set
  that unmasks no tag. A reader who unmasks any tag the query reads neither
  writes nor reads it, and anfra runs that reader's query after a restart.
  So a row here holds what every reader of that mask set may see, the same
  exposure as `query_result`'s stored answers, which are kept masked for
  their owner for 24 hours.
- **Rows are masked once.** A stored row is sent as stored: masking it again
  would hash a keyed hash. Its key holds the mask set and a fingerprint of
  the masking key (a SHA-256 over a fixed prefix and the key, never the
  key), so rows masked under another key, or for another mask set, are never
  found. `query-masking_security_test.ts` proves a replay in the next
  process gives a viewer the same keyed hashes as a run, and a clear reader
  no masked rows.
- **Found only as memory finds them.** A header is found by the request's
  key and the compiler (anfra's version and week start); rows by the SQL the
  reader proved, the runs in force, the UTC day, the limits and the mask
  set. A request a row rule shaped neither writes nor reads it, as
  `compiled_sql` keeps, so readers scoped differently never share rows, nor
  does a person reassigned mid-generation get their old scope's rows
  (`query-masking_security_test.ts`). A row is served for 24 hours after it
  was written at most, whatever reads it; rows of other runs and the least
  recently used past 256 MiB are deleted. A row that does not parse as
  written is a miss and is deleted.
- **Only the api can write a row it will serve.** Stored rows are sent
  without masking them again, so a row planted with clear values would
  reach a masked reader as they are. Each row therefore carries an
  HMAC-SHA256 over its kind, key, compiler, runs and body, under a key
  HKDF expands from the masking key (so from `AUTH_SECRET`), never the
  masking HMAC itself, whose outputs readers see. A row whose MAC does not
  match is a miss and is deleted; without a masking key nothing is kept or
  read. A writer of the table without `AUTH_SECRET` can delete rows, so cost
  a warehouse run, and can put back a row the api wrote under the same key,
  which holds the same answer: the runs and the UTC day are in every key. It
  cannot add or change one that is served
  (`kept-answer-store_security_test.ts`).
- **Who reaches it.** api_rw reads, inserts and deletes rows, and updates
  only `used_at`. backup_reader holds MAINTAIN only: migration 0130 revokes
  the SELECT it inherits on every table the migrator makes, on this table
  and on `compiled_sql`, which kept it since 0127. Backups leave both
  tables' rows out; `grants_security_test.ts` pins both.

#### Answers warmed before readers ask, 11 December 2026

`answer-warm-up.ts` fills the kept answers above before people ask. It reads
every page's default state, and each read REST, MCP, the CLI or a report
asked at least twice, once for each reader shape: a set of roles and attributes, which
decides a reader's row rules and mask set. It reads again when a publish,
rollback, catalog sync or new UTC day changes the runs, catalog or day; a
reader of a shape not yet warmed has that shape alone warmed. It starts at
boot, reading for the shapes of last week's readers, so a restart or deploy
leaves no reader's pages cold; a fresh deployment with no readers warms
nothing until someone reads.

- **Every warm read is a governed read.** It goes through the same page read
  and query service a reader's request takes: Cerbos decides it, `audit_event`
  records it before and after anfra, the row plan and masking proofs run on
  its SQL, and its rate limits apply. Its principal is a service account named
  `answer_warm_up_<shape digest>` with that shape's roles and attributes and
  no other grant. Both project schemas refuse a declared service account
  named with that prefix, so no project account shares its rate counters,
  results or audit rows. Cerbos sees `principal_kind: service_account`, so a
  policy that tests the kind or the id can decide differently for it than for
  a person of the shape: that only refuses the warm read, or fills an entry
  under another mask set or SQL that no such person finds. A refused read is
  counted and skipped.
- **Nothing it reads leaves the process.** It answers no request and sends
  nothing. Its page reads keep no part in the result store (`stores` is
  false); a query that must be stored, such as a sorted table, is stored under
  its own principal, which no request reads. The rows go only into the
  kept answers, under the keys above.
- **A reader takes only what its own SQL and mask set find.** A warm read
  fills an entry exactly as that shape's reader would. A later reader finds
  rows only through the SQL its own proofs ran on and its own mask set, so a
  warm read for one shape gives no other shape anything;
  `query-masking_security_test.ts` proves a warmed row-ruled read is found by
  a reader of the same shape and by no reader of another, and that the warm
  reads are decided and audited as the warm-up's own account.
- **The shapes it learns are bounded and hold no identity.** Shapes come from
  readers seen since start (people and service accounts reading as themselves,
  never an export, an impersonation, an alert check or an anonymous reader)
  and, since 12 December 2026, from `recentReaderShapes`: at most 500 people
  and service accounts with an allowed dataset read in `audit_event` in the
  last 7 days, the warm-up's own accounts left out. That audit set includes
  rows alert tests and exports write under the recipient's id, but a principal
  only names whose shape to read: a person's shape is resolved now through
  `public.access_person`, as a token sign-in resolves it, so a banned,
  pending, revoked or deleted person gives none, and only roles and attributes
  leave the database (`- 'assignments'`); a service account's is its entry in
  `access/service_accounts.yml`, or none once removed. So every shape is one a
  real principal holds now. Nothing of them is logged; the report holds
  counts. Only roles and attributes are kept, at most 200 shapes and 500
  repeated reads of at most 16 KiB of input each, and a pass reads for at most
  50 shapes, the most recently seen first. Before 12 December the assigned
  shapes sat behind a setting nothing set, so a start warmed no shape.
- **Its audit rows are kept and counted apart.** Rule 5 keeps every warm
  read's rows in `audit_event`: about pages times shapes times one plus two
  per query each pass, a pass after each publish, catalog sync and UTC day. A
  page read the engine failed (5xx) or the warm account's own rate limit
  stopped (429) is read again, at most 6 times per shape and page in one
  generation, the wait doubling from 15 s to 10 minutes, and nothing is read
  while anfra fails its health check. The ops query latency budget leaves the
  warm-up's account out; the usage rollup still counts it as an agent until
  its own change.
- **It never crowds out readers.** Its reads take the background admission
  lane, behind every reader's, with a pause between reads, and each shape's
  account waits 1.1 s per dataset it read before its next read, under the
  60 tokens a minute each principal has. A pass while a
  publish is switching waits for the switch; a new generation frees the old
  one's entries (`dropOtherRuns`) before it reads. A reader of a warm read's
  shape may wait for that read once anfra admitted it (below), never while
  it waits in the background lane.

#### Readers join a read in flight, 12 December 2026

A request that finds no kept answer and runs anfra leads a flight
(`apps/api/src/services/answer-flights.ts`), keyed by the kept answer's key
and the reader's access version (`accessVersion`, its roles and attributes).
Once anfra admits that run past its lane's queue, a reader with the same key
waits for it instead of running the same query beside it, as a reader does
while the warm-up reads after a start.

- **Joining changes when, never what.** The flight carries no rows, header
  or SQL. A joiner was decided by Cerbos, audited and had its masking
  decided before it waits. Afterwards it looks up the kept answer like any
  later reader: through its own proof of the kept SQL and the rows of its own
  mask set, masked on the way out.
- **A shape does not decide the mask set.** Cerbos sees a principal's kind
  and id too, so the warm-up's account and a person of the same shape can
  decide differently. Then the person finds no rows of its mask set and runs
  its own read. The shape decides only who waits for whom.
- **Bounded.** A joiner waits at most to its own deadline. The flight ends
  when the leader keeps its answer, stops, fails, or reaches its own deadline.
  A read whose answer cannot be kept is not joined: one proved before it runs
  leads no flight when its SQL is bounded in hours, and one not proved becomes
  joinable only once anfra sends the SQL it runs, ending its flight if that
  SQL is bounded in hours; rows past the keep budget end it too. For 60 s
  after a read that kept nothing, readers of its key run their own. A lead
  whose run anfra has not admitted, such as a warm read queued behind live
  readers, passes to the next read of the key. A joiner whose leader kept
  nothing runs its own read with what is left of its deadline.
- **Accepted: a reader can tell that a reader of its own shape, or the
  warm-up, is running the same query now**, from how soon it is answered.
  That is activity, never data, and extends "a hit is faster" above.

#### One compile for a governed query, 2 December 2026

Spec: `docs/specs/2026-12-02-compile-each-query-once.md`. A query with row
rules or policy tags is proved on its compiled SQL before anfra runs it, and
anfra compiles it again to run it. The api keeps the first compile's SQL
(`apps/api/src/services/compiled-sql.ts`), so a repeated query costs anfra one
compile instead of two.

- **What is kept.** SQL only: never a decision, a mask or a row. The key is a
  SHA-256 of the dataset, the AQL, the input with the row rules' filters
  joined and the dataset's compile digest. That digest, built with the
  catalog (`dataset_digests`, `semantic_source.py`), covers the files of the
  dataset's own block and of every Model and Relationship block its code,
  SQL or AQL names, and every one those name, to the end (a query model's
  `{{ #base }}` reads base), and the warehouse type and settings from
  `stack.yml`, so a deploy that changes only other datasets keeps its SQL.
  A dataset whose inputs cannot all be placed (a model declared twice, a
  file the reader does not parse) has none, and is keyed by the whole served
  semantic source digest, as is everything when the catalog has no
  `dataset_digests`. A digest that missed an input would cost a compile and
  one warehouse run of SQL proved only as it streams, never a wrong answer:
  the next bullet but two. SQL with no date literal is
  keyed without the UTC day. SQL with a date bound is kept only from a source
  that qualifies for calendar replay (see "No clock read is replayed on a
  later day" under kept answers): with fixed page dates it is keyed without
  the day, and when its query holds through one UTC day (a relative period
  of a day or coarser, the check kept answers use) it is keyed with the day
  and is neither read nor kept within 30 seconds of midnight UTC.
  The runs in force are not in it either: a publish changes which generation the marts views
  read, not the SQL, and each request proves the SQL by the runs now in
  force. It holds no principal: two readers with the same rule values send the
  same input and get the same SQL.
- **Every request proves it.** The row-plan check and the masking plan check
  run on the kept SQL before anfra runs anything, for each request, as on a
  fresh compile. A reader whose proof refuses a kept plan is refused before
  anfra runs it, whoever's run kept it.
- **What may be kept.** SQL is kept only after a run that proved it and
  whose streamed `compiled` SQL equalled it. A plan a proof refused on its
  first compile is never kept.
- **anfra runs the kept SQL.** On a hit, the streamed `compiled` SQL is
  compared with the kept SQL. When it differs, the kept SQL and any kept
  answer for the request are dropped, a warning with reason
  `compiled_plan_changed` is logged, and the streamed SQL is proved for this
  reader before its first row is read, as a fresh compile's is (below):
  nothing of that run is kept, and a proof that refuses it refuses the
  request. Until 12 December 2026 a mismatch answered 503 instead; the
  reader now gets an answer in the same request, and the warning shows a
  dataset digest that missed an input. anfra starts the run as it announces
  the SQL, so such a mismatch costs one run on the warehouse before the
  stream's own proof refuses or admits its rows: a function the proof
  refuses has then run once. A day-keyed hit whose UTC day ended before
  anfra ran it is handled the same way, logged at info.
- **A fresh compile is as before.** When anfra compiles the run differently
  from a fresh compile (a deploy or UTC midnight between the two calls, or a
  shape anfra compiles differently each time), the streamed SQL is proved
  before any row is kept, as before this change, and nothing is kept.
- **Bounds.** Per api process, in memory: 1,000 entries, 16 MiB and 10
  minutes each at most. A caller who may query can fill it with distinct
  queries, no faster than their rate limit and admission lanes let them run
  queries, and the oldest entries go first.
- **Shared across processes.** A compile no row rule shaped is also kept in
  Postgres (`compiled_sql`, `compiled-sql-store.ts`), by key and anfra
  version: 5,000 rows, 256 KiB of SQL each, deleted after 7 days unread. A
  row-scoped request neither writes nor reads it. A stored row is proved and
  compared like a kept one, so a writer of the table can refuse queries whose
  planted SQL fails the proof and, once per planted row, make the warehouse
  run the request's real compile, which the stream proof then proves; it can
  never change what a query reads.
- **At boot.** Before it serves, the api reads its rows back into memory,
  at most 1,000 and 8 MiB of SQL. Then, without a principal and one at a
  time, it compiles one fixed probe per served dataset
  (`explore { measures { probe: 1 } }`, no field named; its SQL is discarded,
  never kept or stored) and up to 200 stored requests from the last 7 days
  that a new definition or anfra changed, or that are keyed by an earlier
  UTC day, one at a time (`compile-ahead.ts`). When anfra runs several
  processes and the engine lists them (`processes()`), it compiles one per
  process at a time and up to 200 per process, 2,000 at most. A row it
  compiles again keeps the age of the read it was compiled for, so it never
  outlives 7 days unread. It waits at most 20 seconds; the
  rest continue after it serves, each starting only while no reader's query
  waits for anfra and at least half of anfra's slots are free. A stored
  request is a caller's text, anonymous callers' included, so it is sent only
  if it passes the checks that precede a reader: a valid input, well-formed
  AQL, no `mb_source_` name and no passthrough off the list. It compiles
  only; no row is read and nothing is decided or audited. It keeps SQL by
  the rules a run keeps it by.
- **Before midnight UTC.** From 15 minutes before 00:00 UTC each api
  process compiles the next day's SQL for the stored requests of the last 7
  days whose SQL holds through one UTC day, under the same checks, budget
  and yielding, stopping 30 seconds before midnight. It reads today's SQL
  without marking it read, and the next day's row keeps the age of the read
  it was compiled for, so compiling ahead never keeps a caller's request,
  or its filter values, past 7 days unread. anfra compiles them
  from the next day's start: the api adds `seeds.referenceTime` to the
  compile's input after admission, a time it computes itself; the admitted
  input has no `seeds` (its schema is strict), so no caller can set a
  reference time, and no `/core.query` ever carries one. A next day's SQL
  is stored only when a compile from the start of today gives exactly the
  SQL kept for today, so a reference time that showed in the SQL as more
  than its day keeps nothing. Its row is proved and compared like every
  stored row: if anfra runs anything else the next day, the row is dropped
  and the reader's answer comes from the SQL anfra runs, proved. Row-scoped requests
  are not stored, so they are not compiled ahead.
- **Every page's default read, planned ahead.** At boot, inside the same 20
  seconds and before the stored requests, and again after each passed catalog
  sync or change of the runs in force (looked at every 15 seconds), the api
  plans every page's default read as a person's open page plans it and
  compiles each query it sends, planned and deferred (`compile-pages-ahead.ts`).
  - *As whom.* `compile_ahead`, a service account with no roles and no
    attributes, so no row rule and no mask set. Both project schemas refuse a
    declared service account of that name, and no credential resolves to it.
  - *Decided and audited apart.* It plans through report, model test,
    catalog and page services of its own, built by `createPagePlanner`, which
    takes no query service and no audit log. They decide with
    `planningAuthorizer`, which allows every question the planner asks,
    holds no admin permission and throws for any other principal, and write
    to `planningAudit`, which keeps no row and throws for any other
    principal. So it plans a page as the page's widest reader would, and may
    compile SQL of a page or metric a given reader may not see. That SQL is
    the definitions' alone: no row rule is joined and the page's defaults
    come from git. It is stored as a run's is, and a reader reaches it only
    under the key its own decided and audited request makes, then proves it
    before anfra runs it. Accepted: `compiled_sql` holds SQL of pages no
    reader opened, which tells a reader of that table no more than the
    definitions in git do.
  - *Compiles only.* Its page read plans (`plan: true`) and never runs; its
    query service rejects any call. Each request passes the checks a stored
    request passes, then `compile-ahead.ts` compiles it behind readers and
    keeps it by a run's rules. No row is read and no answer is kept. Its
    rows are stored as read six days ago, so they never outrank a reader's
    row in the boot's probes, read-back or recompiles, and a page nobody
    reads leaves the table after a day.
  - *Behind readers.* It plans a page only while no reader's query waits for
    anfra, and compiles under the same rule.
  - *One audit row a pass.* `audit_event` gets one row a pass, action
    `compile_ahead`, resource `compiled_sql` `pages:<boot|catalog|publish>`,
    with the queries compiled in `rows`, written when the pass settles (the
    boot's may settle after the api serves). A pass that stops on an error
    writes `status` `error`. Usage counts `describe`, `query` and `view`
    rows, so the planner never shows as a reader.
    `compile-pages-ahead_security_test.ts` pins the principal, both refusals,
    the planner's own services on a real page with no audit row and no
    query, the trigger and the rows; `compiled-sql-store.test.ts` pins the
    boot order, the budget, the rows' age and the readers-first lane. That a
    row-ruled reader keys and proves its own SQL is pinned by
    `query-masking_security_test.ts`.
- **After anfra restarts.** The api's health check reads anfra's
  `instance_id` from `/core.status`, the allowlisted status call. When a
  healthy answer carries a new one, anfra restarted while the api kept
  running; when the first healthy answer follows a failed one, anfra came up
  after the api's boot warm-up. Either way the api compiles the same fixed
  probe per served dataset again, in the background, one at a time, without
  a principal, and stops between datasets when it shuts down. A reader's
  request never starts it. Something that can answer the api's status call
  as anfra can make the api send these probes, which name no field and read
  no row; that sender can already answer every query.
- **Accepted: a hit is faster.** A hit skips about 135 ms of compile, so a
  caller who may query a governed dataset can tell from the time whether the
  same dataset, AQL and input ran in the last 10 minutes, or, for a request
  no row rule shaped, in the last 7 days on any api process. The input holds
  the row rules' filters, so a caller without row rules can probe whether a
  reader with given rule values asked a given query within 10 minutes. That is activity, never
  data, as with the embeddings cache (B6); it stops being acceptable if a
  query's text or input itself becomes secret.

#### The page read, 2 December 2026

Spec: `docs/specs/2026-12-02-page-query-planner.md`. `POST
/api/v1/pages/{path}/read` reads a page's data in one request: the api turns
its blocks into queries, merges the numbers one query can answer, and streams
one NDJSON line per block part as each query lands, top of the page first.
Code: `apps/api/src/services/page-read.ts`, `page-asks.ts`, `page-plan.ts` and
the route in `apps/api/src/rest/pages.ts`.

- **A new door for the demo.** The route is a POST an anonymous visitor may
  reach (`isPageReadRequest` in `anonymousMayReach`). Admission counts it as a
  query request: it takes the address's query token, passes the capacity
  check and reads its body under the body readers' caps, as `POST /query`
  does. It reads; it changes no definition, access or curation (rule 6).
- **Every query is an ordinary query.** The page is decided as reading it
  is, then each planned query goes through `queryDataset` with the read's
  request id: its own Cerbos decision, its own `audit_event` pair and a
  `link_query` row tying it to the read, the row-plan proof and the masking
  plan check on its compiled SQL, the per-reader masking of its answer, and
  whatever the query service keeps for any query (the kept compile of a
  governed query, the stored result). A part refused by its query carries
  that refusal; the rest of the page still reads.
- **Its audit rows go out together, and nothing leaves before them.** The
  read's queries write their rows through one batched log
  (`batchedAuditLog`, keyed by the read's prepaid receipt): the rows
  recorded in one turn of the event loop go in one insert, which starts at
  once and waits behind no other, so queries that finish together share a
  round trip. Only the read's own receipt, for its
  own reader, shares its log; every other caller writes as before. A query
  still waits for its decision row before anfra. Its result row is handed to
  the read instead of held in the query's lane: the read sends none of that
  answer's parts before the row commits, and a query that stops after handing
  it on leaves a handled promise, never an unhandled rejection. One failed
  insert, of decision or result rows, refuses every row in it and every row
  after it, and refuses the whole read: it sends nothing more and fails,
  where a single query's audit failure used to refuse only that query's
  parts (rule 5). Parts already sent belonged to rows already committed.
  Tests: `audit-log_security_test.ts` ("a read's batched log") and
  `page-read_security_test.ts` ("a page read's audit rows").
- **AQL comes from page definitions only.** The body holds the page's filter
  values, an entity value and `plan`. Filters the page does not declare are
  ignored; period and comparison come from fixed lists and become computed
  dates. Dimension filter values and the entity value reach the query only as
  structured `input` filters, never as AQL text, the same input a block's own
  `POST /query` sends. The AQL is built by the builders the browser uses
  (`packages/charts/src/page-queries.ts`) from the page's blocks and the
  catalog's dates. The planner may leave a table out using the reader's own
  `record_types` from `getPage`, and never adds an ask from them; the
  browser then reads that table through `POST /api/v1/query`.
- **Row-ruled datasets keep plain selects.** On a dataset with row rules,
  asks merge only when they share one date range, and the merged query is a
  plain filtered select with no filtered measures, which the row-plan proof
  accepts as before. The planner never emits a filtered measure there, and
  never merges a series' windows there.
- **A merged series widens nothing.** A trend's or sparkline's windows of one
  block merge into one query only on a dataset without row rules: the same
  metric, date field, grain and input, a measure filtered to each window and
  a filter that is exactly their union. It names nothing its windows' own
  queries do not, so Cerbos decides the same dataset and the masking plan
  checks the same fields; a masked measure is masked in every window. Windows
  merge only when no bucket holds dates of two, or every bucket that does lies
  wholly inside both, so each bucket groups the rows its windows' own queries
  group. Each part's rows are only its own window's buckets, with its own
  window's measure (`partAnswer`), and an answer
  the planner cannot split refuses those parts. The part keeps the merged
  query's stored result, link and warnings, which hold both windows: the same
  reader reads both windows on that page, and a stored result answers only
  the reader it was made for. Tests: `page-read_security_test.ts` (a merged
  series' masking and refusals per window, windows sharing a whole month
  included, a row-ruled series kept apart).
- **A map is bounded and refuses a masked coordinate.** A map reads at most 5,000
  points (2,000 for an anonymous visitor), and a masked latitude or longitude
  refuses the whole map's part with `masked_field_filter` rather than
  plotting it. Tests: `page-export-masking_security_test.ts`.
- **Bounds.** A read runs at most 40 queries and refuses a page that needs
  more with `page.too_many_queries` before any query runs. It pays rate-limit
  tokens by batch (`openPrepaidRead`): the opening token pays the first
  dataset and each further dataset draws one more, as a goals read does. A
  browser session's read pays one `browser_read` token for the whole read,
  its alerts block's value queries included (B1, the api's query limits).
  An alerts block's value queries are outside the 40-query cap and have
  their own: a read runs at most 40 alert queries (`MAX_PAGE_ALERT_QUERIES`,
  two a rule, the period and its comparison), and an alerts block that would
  take it past them is refused with `page.too_many_queries` and runs nothing,
  the blocks above it still read. In a browser session's read the value
  queries pay their datasets' batches on the read's one `browser_read`
  token and their rows join the read's audit; for any other caller each
  pays its own `query` token, as through `GET /api/v1/alerts` (B3, "Alerts
  evaluated as the viewer"). Either way each rule and each value query is
  decided by Cerbos and audited as the route does it. `"plan": true` runs nothing and draws no limiter token for a
  signed-in caller. An anonymous caller's plan is still a page read to admission: it
  takes the address's query token like any other read of the route.
- **Admission is held for the stream's life.** An anonymous read's queries run
  on its admission lanes (`anonymousLanes`), one query a lane under the
  one-query rule. The request's own slot stays held after the handler returns,
  until the stream ends: after the done line, on a client abort or on a
  failure, and it comes back exactly once (`holdAnonymousAdmission`). A client
  that leaves aborts the running queries, so the slot returns when they
  settle. The stream applies the query send rule to the client's reading:
  after the 5-second grace a client must take 256 KiB a second of what waits
  for it, or the read aborts. Time spent waiting for queries does not count,
  so a slow query cannot be mistaken for a slow reader. The plan and every
  refusal are ordinary JSON answers and keep the default query send rule.
- **An anonymous read ends within 15 seconds.** Its whole run, refused parts
  and queries included, has one deadline (`ANONYMOUS_PAGE_DEADLINE_MS`, the
  page export's too). When it passes, the running queries stop, and once they
  settle the read ends with one `demo_busy` line and no done line, and its
  admission comes back. A signed-in read has no such deadline: each of its
  queries keeps the engine's own.
- **A failure after the stream starts is logged.** No error answer can follow
  the 200, so the route logs it, with the request id, the error's kind, its
  `code` when it is a refusal and its stack frames for an unexpected one,
  then cuts the body short. It logs neither the error's message, which could
  quote a value, nor any line. A client that left or read too slowly is
  logged at info.
- **The byte cap is on the stream.** An anonymous read sends at most 1 MiB
  (`ANONYMOUS_ANSWER_BYTES`), its last line included. When the next line
  would pass it, the read stops the remaining queries and ends with one
  `demo_result_too_large` line and no done line.
- **An export renderer reads its own page only.** The page export bearer
  reaches this route for its own page alone, with its own filters and entity,
  and its queries keep the bounds of its block queries: its datasets, its
  filters and its pinned periods ("Page PDF and PowerPoint export render
  credentials"). A query outside them is refused for its parts before it runs.
  The body is checked only under a JSON Content-Type, the one the route
  reads; any other is refused, since the route would read it as no filters.
- **Accepted: the plan shows the page's queries.** `"plan": true` and
  `mb pages plan` show each planned query's dataset, priority, the blocks it
  serves and its AQL. That is the page's datasets, metrics, date fields and
  AQL shapes, which the same caller already reads: the page's blocks through
  `GET /pages/{path}`, the metrics and datasets through the catalog routes,
  and the same AQL a block's own query sends from the browser. The plan is
  decided and audited as the read is, so a caller who may not open the page
  gets its refusal instead. The plan's shape also shows whether a dataset
  carries row rules: there, asks merge only when they share a date range, so
  a page's scalars for different periods stay separate queries. That tells a
  reader that a dataset has a rule, the same for every reader, and nothing of
  what it keeps: the plan holds no row values and no attribute values. Which
  datasets carry row rules is set in the project's dataset catalog in git, a
  definition rather than a secret, so it is accepted. A plan leaves out a
  table whose record key changes its query, decided from the reader's own
  `record_types`, which shows only what that reader's `getPage` already
  shows. It
  would stop being acceptable if a page could hold a query its readers may
  not otherwise see, or if the plan carried a row rule's values.

#### Column policy tags on the query path, 28 November 2026

Spec: `docs/specs/2026-11-28-column-policy-tags-and-masking.md`, decisions
2 to 4 and 6. anfra cannot mask, so the api does, as it does row rules.

- **Decision.** Every query reads the tags the catalog publishes on mart
  columns, dimensions, measures and metrics, and decides only those it
  touches: the tags on the columns each compiled plan names and on the
  answer's fields, each once, through Cerbos `unmask` in batches of 50. A tag
  first touched by the streamed plan or the header is decided then, before any
  row is kept. A Cerbos or catalog failure refuses the query; it never unmasks.
- **One parse per plan, one catalog per read, 11 December 2026.** Every
  checker reads a plan's tree and tokens through `plan-syntax.ts`, which keeps
  them by the plan's exact text in a bounded process-wide cache: each plan is
  counted as its text plus 64 bytes a tree node and 2 KiB a plan, more than
  its heap, within 16 MiB, and plans over 120,000 bytes are never kept, nor is anything of them
  (security review H1). A tree is a pure function
  of the text, so it needs no invalidation: a generation, tag or policy change
  that changes the plan changes its text. Trees are deep-frozen, so a checker
  that wrote to one would throw rather than change what the next reader
  proves; planNames' sets refuse writes too, and a failed parse is never kept. Nothing about a reader is kept
  there: tags, policies, row rules, the binder against the recorded columns
  and Cerbos are decided on every call. A page or goals read's queries share
  the tag catalog the first of them validated (`createPlacementReader`, keyed
  by dataset and runs in force), validated after the read began, so a tag
  change committed mid-read reaches the next read rather than the read's later
  queries; a failed validation is not shared, and a changed generation is
  validated anew. Across reads, a kept catalog is served while its mark
  holds (`change-marks.ts`, migration 0126, `docs/decisions/change_marks.md`).
  Statement triggers on `catalog_node`, `catalog_edge` and the three policy
  tag lineage tables record each writing transaction's id in
  `change_record`, domain `catalog`, inside that transaction, truncates and
  statements that match no row included. Each writer inserts only its own
  id, so no writer waits on another. A miss reads the catalog and its mark
  in one repeatable-read snapshot; a hit is served only if no committed
  record of the domain is invisible to that snapshot and the domain's
  `change_horizon` row is the one it saw. Every compaction and every restore
  writes that row anew, so either makes every earlier mark stale, and a
  missing horizon answers changed. Backups leave `change_record` out, and
  the recovery runbook's `clear-logins` deletes any an older archive holds
  and writes each horizon row at its own transaction id before an API starts. This replaces a content stamp that gave
  up above 8,192 rows or 1 MiB, so a large project read its whole catalog on
  every query. A kept catalog is bounded by its own count, 8 MiB, four per
  process; a larger one is read anew each time. Only the migrator, which
  owns the tables, or a superuser can disable the triggers or set
  `session_replication_role`; `change-marks_security_test.ts` proves they
  are enabled on all five tables and that neither the API nor the jobs role
  can write, delete or fold the record.
  So that a reader's first query rarely reads a catalog whole, the api reads
  the catalogs of the datasets used most recently at start and again when
  one may have changed (`masking-warm.ts`, migration 0129): statement
  triggers on the same five tables and on `publish_intent`, and a row
  trigger on a passed publish or rollback `run_step`, notify channel
  `catalog_change` on commit, and the api listens on one api_rw connection
  of its own, with a 60-second reread as the net for a lost notice. These
  rereads go through the same cache and snapshot rules and decide nothing
  per reader. Any app login can send a `catalog_change` NOTIFY. It is only a
  hint: it starts one reread, rereads are coalesced one at a time, and every
  query still checks the mark itself, so a forged or suppressed notice costs
  speed, never a stale catalog. The trigger function runs as the writer,
  is not a definer, and has no public EXECUTE; restore skips it.
  The same mark keeps one catalog graph per api process
  (`catalog-graph.ts`, `docs/decisions/catalog.md`): node ids, kinds, names,
  datasets, the hidden flag and freshness keys, and every edge, from which
  the data freshness walk and metric text are answered in memory. Visibility
  stays per request: Cerbos decides the datasets and reports, and `shows`
  applies the `VISIBLE` rule to them in TypeScript. Answers derived under a
  visibility are kept keyed by that exact visibility, so they are shared
  only between readers Cerbos gave the same datasets and reports. A graph
  read by a transaction that has written anything is never kept, so
  uncommitted rows reach no other reader, and a reader whose snapshot does not
  hold every transaction the kept graph's snapshot holds, or that reads
  another database, reads its own graph and keeps nothing. The rows of the
  catalog's own statements (`KEPT_STATEMENTS`, reading only `catalog_node`
  and `catalog_edge`) are kept with the graph keyed by the statement and its
  exact parameters, visibility included, and served under the same rule; a
  reader that shares another's load after a change does so under it too. The
  api also reads the graph at start and about 2 s after each catalog change
  (`keepCatalogGraphWarm`), as a read-only snapshot through the same
  `catalogGraph`, so the graph it keeps is kept under the same rules; a
  request that comes sooner still reads its own.
  `catalog_security_test.ts` holds
  `shows` to the SQL predicate on every fixture node and visibility and each
  metric text part to its statement; `catalog-data-freshness.test.ts` and
  `catalog-scale.test.ts` hold the walk to its statement on the hostile seed
  and at the larger project's scale; `catalog-graph_security_test.ts` proves
  an uncommitted or rolled-back write, or a graph newer than the reader's
  snapshot, is never served, that a commit or a fold replaces the graph,
  that kept statement rows follow the same rule, and that every kept
  statement reads only the catalog's tables.
- **Plan check.** For a caller with a masked tag, `verifyMaskedPlan` in
  `apps/api/src/semantic/masked-plan.ts` reads the compiled plan before any row
  is requested and the streamed plan before its header is used. A masked
  column may only be an output value, a GROUP BY under `sha256` or
  `sha256_number`, or the argument of an aggregate its tag allows. Filters
  answer `masked_field_filter`, `deny` answers `masked_field_denied`, and
  everything else, a shape it cannot read included, answers
  `masked_field_use`. A relation the catalog cannot name takes the tags of
  every catalog column of the same name. Names compare without case, an
  unqualified name counts every enclosing relation's column, and a
  `NATURAL JOIN`, any set operation, a comment or a duplicate output name is
  refused while a tag is masked. So is any table function but `unnest` of
  constants, and an unqualified name that binds to an output name carrying a
  masked tag, as DuckDB binds one in WHERE, GROUP BY, HAVING and the select
  list. Column names come from the parse tree, so a keyword-named column is
  decided, and a carried tag decided neither way is refused. A `year` key
  takes the year in UTC; any other time zone constant is refused. A tag in
  `policy_tags_unfit` denies.
- **Functions that read columns they do not name (P-C1).** AQL's SQL
  passthrough emits any function name, and DuckDB's `COLUMNS('regex')`
  reads the columns a constant matches, so a prefix filter recovered a masked
  value. While a tag is masked, the checker accepts only the functions in
  `MASKED_PLAN_FUNCTIONS`, each reading its arguments alone, in no schema or
  `pg_catalog`. It refuses every other function, a star inside an
  expression, a row value, a field of one or inside a column, a relation's
  name read as a column (`o::text`, `to_json(o)`, `main.t`,
  `memory.marts.t`), which DuckDB reads as the whole row, a positional
  reference `#N`, which DuckDB reads as the Nth column of the FROM relation,
  alone or glued to the operator before it (`'c'=#1`, `''||#1`, `2*#2`,
  which parse as one operator whose name holds `#`), and a name of four or
  more parts. An unqualified `col.field` whose first part names no relation
  in scope is refused wherever it stands when column `col` carries a masked
  tag, as `o.col.field` is, and a named `WINDOW` is checked like an inline
  `OVER`. A plan holding a function off the list, a row value or an operator
  holding `#` marks every tag touched, so the caller's tags are all decided
  before the plan is checked. The list holds only what anfra emits for typed
  AQL; its comment says how it was built and how to extend it.
- **Two walls against AQL's raw-SQL escape (fix 3g).** Every checker hole
  since 3a came through anfra's SQL passthrough functions (`sql_*`, `agg_*`,
  `ai_*`), which paste a native call into the compiled SQL. The checker
  alone had to win against the whole DuckDB and Postgres grammar. So the
  first wall is the caller's AQL: while any catalog tag is masked for the
  caller, the query service scans the AQL and the whole query input, raw
  text and any case, and refuses a passthrough call with
  `masked_field_passthrough` before anfra compiles. Every route reaches it
  through `queryDataset`. Without a plan the catalog's tags stand in for the
  plan's. The plan checker is the second wall and keeps every refusal.
  Dimension, measure and metric definitions in git are reviewed and may call
  passthrough; reports and pages in git run through the same check and are
  refused for a caller with a masked tag. The checker's whole-row and star
  refusals must stay, because `private__table_to_json` is callable. The
  catalog sync gives a definition it cannot read every tag. This holds while anfra's
  compiler applies no column rules from `dataperm` attributes.
- **A passthrough reads only its arguments, for every caller (security
  review, 2026-12-06).** The two walls above stood only while a tag was
  masked or a row rule applied. For anyone else a passthrough ran any SQL
  the warehouse reader could: `sql_text('query_to_xml', 'select ... from
marts.<another dataset''s mart>', ...)` answered on pinned anfra 0.24.0
  over Postgres, past Cerbos's per-dataset decision, and a `strpos` filter
  over it gave a yes/no form. Now the query service reads each `sql_*` and
  `agg_*` call's first argument and accepts it only as a plain quoted name on
  `BOUND_PLAN_FUNCTIONS` (functions that read nothing but their arguments,
  shared by DuckDB and Postgres); a name it cannot read plainly and every
  `ai_*` call are refused too, and so is a passthrough that takes its
  receiver from a pipe (`'read_csv' | sql_text('date')` and
  `('read_csv' | (sql_text('date')))` compile to `read_csv('date')`), with
  any spaces or opening parentheses between, whatever it names. A caller's
  passthrough is checked against `BOUND_PLAN_FUNCTIONS` alone, never the
  natives a dataset's definitions name. The first wall reads AQL text, so
  it is not the boundary on its own. The refusal is `403
passthrough_not_allowed` with the field and the function, after Cerbos and
  before anfra, audited, for every route through `queryDataset`. As a second
  wall, every compiled plan of every project, tags or none, is parsed and
  refused unless it is exactly one SELECT (no COPY, SET or second
  statement, and no INTO, locking clause, INSERT, UPDATE, DELETE or MERGE
  anywhere in it, a CTE or subquery included), and when it calls a function
  off that list, beyond the native functions the dataset's own definitions
  in git name through a passthrough, or in a schema other than
  `pg_catalog`, a function
  in FROM other than the table functions bindPlan reads (`unnest`,
  `generate_series`, `range`, `generate_subscripts`, `json_each` and its
  kin, whose arguments are checked), an XML or JSON table construct, a session value such as
  `current_user`, or a cast to a `reg*` or `xml` type or to its array type
  (`_reg*`, `_xml`; in 0.1.0 the wall refused only the element types, so
  `::_regclass`, a `CAST` to it and `_regclass '..'` passed, fixed with the
  scanner's matching gap). A plan over 256 KiB,
  what `query_execution` records, is refused by its size as
  `query_sql_too_large` before it is read. The wall runs on the plan
  compiled before anfra runs it whenever a row or masking proof applies,
  the AQL or input names a passthrough, a dataset metric names a native on
  `READS_BEYOND_ARGUMENTS` through a passthrough, or the dataset's
  definitions could not be read from anfra (security review M2,
  2026-12-06). Otherwise it runs on the plan anfra
  streams, which arrives after the warehouse ran the query and before any
  row is passed on; such AQL names no passthrough, so its plan calls only
  what typed AQL compiles to (`row-scoped-aql_security_test.ts`,
  `masked-plan-functions_security_test.ts`, which also compiles every
  template metric and AQL built-in on DuckDB and requires each plan to pass,
  and `query-caller-sql_security_test.ts`, DuckDB and Postgres). The
  natives a definition names are a bounded allowance (security recheck,
  2026-12-06): a native on `READS_BEYOND_ARGUMENTS` in
  `apps/api/src/semantic/masked-plan.ts` (readers such as `read_*`,
  `parquet_*`, `glob`, `sniff_csv`; SQL text such as `query`,
  `query_table`, `*_to_xml*`, `ts_stat`, `dblink*`, `crosstab*`; settings
  and the session such as `getvariable`, `current_setting`, `set_config`;
  the catalog such as `pg_*`, `duckdb_*`, `pragma_*`, `has_*_privilege`,
  `to_reg*`; sequences; large objects `lo_*`; and the `xml*` functions,
  read from both warehouses' function catalogs) is refused in the plan even
  when a definition names it, with a suggestion to read it in a dbt model
  (`query-governed-natives_security_test.ts`). The definitions behind the
  allowance are read again after each passed catalog sync, so a redeploy
  does not keep an old one. Residual: between an anfra redeploy and the
  next passed catalog sync, the cached definitions are the old ones, so a
  native a new metric names is checked only on the plan anfra streams.
  Refused at build time, as a lexical check (security review M1,
  2026-12-06, rechecked by a second security review): anfra's `show`
  carries no model field definitions, so the api cannot see a model field's
  raw `@sql` before anfra runs a plan, and a call to a native on the deny
  list there, such as `current_setting` or `setval`, would run in the
  warehouse once before the wall refused the answer. `mb check` refuses it
  in the field itself (`semantic.raw_sql_reads_beyond_arguments`,
  `semantic_rules/raw_sql.py`): any call, `cast` or `TREAT` to, `::` to, typed
  literal of (its string may carry an `E` or `U&` prefix), or function-style
  call of a `reg*` or `xml` type or its array type (`_regclass`, `_xml`), and
  any bare session value (`current_user`, `session_user`, `current_role`,
  `current_catalog`, `current_schema`, `system_user`, `user`). It reads the
  `@sql` of every model or dataset block, measures included, and leaves
  metrics out, because the api reads a metric's definition before the plan
  runs. The deny list is the wall's, never a second one:
  `semantic_rules/plan_wall.py` is generated from `READS_BEYOND_ARGUMENTS`
  and its name forms in `masked-plan.ts` by
  `apps/cli/scripts/sync_plan_wall.py`, and `raw_sql_security_test.py` fails
  when the two differ. The scan is lexical and bound to that list. It reads
  text both ways where DuckDB and Postgres could differ (nested block
  comments, backslashes in strings), refuses a quoted, qualified or
  comment-spaced name, and refuses any `U&"..."` quoted identifier outright,
  because its escapes spell a name the scan cannot read (DuckDB has no such
  form). Residual: a table function in `FROM` that is off the deny list and
  that only the wall's `FROM` allowlist catches still runs once in the
  warehouse before the wall refuses the answer; a function an extension loads
  on first use is on the list only when someone adds it by name. Residual:
  the check runs in `mb check` and in review, not in the api, so a project
  that skips `mb check` is held only by the reviewed pull request (rule 6)
  and the wall's refusal of the answer. Residual: `::aclitem` casts read
  `pg_authid` and are not on the list, a gap the api wall shares.
  Residual: a native off both lists that a
  definition names is accepted in that dataset's plans for every caller,
  and only review of the definition decides whether it reads more than its
  arguments; the deny list is a floor, not a proof, and a function a new
  warehouse version or extension adds is not on it until someone adds it.
  Residual: `warehouse_reader` can read every served mart of every dataset,
  because one reader serves them all; the database cannot narrow it to one
  dataset without a reader per dataset, so the api check is the boundary.
- **Semantic tags before the plan runs.** On every compiled plan the api
  decides each tag of the dimensions, measures and dataset metrics of the
  models the plan reads, or of every field when a relation is one the catalog
  cannot name. A masked tag that sits on no column the plan reads, a
  measure's or a metric's own `policy:` tag, one its fallback for unknown
  lineage or a reference cycle gave it, one of a field it references that
  sits on no column, or one of a dimension without a `reads` edge, marks
  every aggregate, so a filter, sort or HAVING on any
  aggregate is refused before anfra runs the plan, unless the tag's
  aggregates are `allowed`. The catalog sync lists every measure in
  `measure_policy_tags`, `[]` when untagged, and its own tags apart in
  `measure_policy_tags_own`, as a metric does in `policy_tags_own`. Every
  tag of a metric marked `policy_tags_fallback` counts as its own. Without
  them every tag of the field counts as its own.
- **Semantic tags.** At the stream header the api places each masked tag of
  a dimension, measure or metric on the physical columns whose values reach
  its output and proves the streamed plan again, so a filter on a masked
  measure is refused. A field that reads no column marks every aggregate, and
  no filter or sort on an aggregate passes. Both refusals hold for
  `count_only` and `deny` only. An ad hoc field, and a field the
  catalog does not list, such as a measure its model's map leaves out, takes
  every tag of the models it reads, or of the whole catalog for a model whose
  mart the catalog cannot name. A `year` column may be grouped by its year,
  which equals its mask.
- **Reference cycles.** The catalog sync gives a semantic field in or reading
  a reference cycle every tag in the project, not only its model's. This
  over-masks and fails closed, so it stays.
- **`aggregates: allowed`.** It means anyone can compute aggregates on real
  values, including per person when a per-person dimension exists, such as
  `min(customer_id)` grouped by order. It is the spec's meaning, not a bypass:
  a project uses `count_only` or `deny` to hide individual values. A filter,
  sort or HAVING on such an aggregate passes too: it runs on real values, so
  it shows nothing the answer would not (a maintainer, 28 November 2026).
- **Row rules on masked columns.** A row rule that filters on a column whose
  tag is masked for the principal makes every query of that dataset refuse
  with `masked_field_filter`. This fails closed.
- **Masking.** The query service masks each masked output column in every
  batch before the result store sees it, so pages, CSV links and answers hold
  only masked values. `sha256` and `sha256_number` are an HMAC-SHA256 keyed by
  HKDF over `AUTH_SECRET` with the label `metrics-book masking`; without the
  key they refuse. An unknown mask or aggregates value reads as `deny`. A
  timestamp is hashed, and its year taken, as its UTC instant.
  `sha256_number` stands in with 1 to 999,999,999,999,999.
- **Audit.** `audit_event.after` records the decided tags as
  `{unmasked, masked}`, two empty lists before any is decided, for
  impersonated queries too (migration 0089).
- **Stored results and CSV links (phase 3b).** `query_result.masking` keeps
  the decision a stored answer was made with: the tags it shows in the clear,
  the tags it shows masked, and a digest of the catalog's tag placement
  (migration 0090, INSERT granted on that column alone; migration 0091 makes
  its checks require every listed tag to be a string). The digest covers only
  which tags sit on which columns, fields, measures and metrics, which mart a
  model reads where that mart carries a tag, and each tag's mask and
  aggregates, so a sync that adds an untagged field refuses no stored read. Each column also
  keeps the tags it shows in the clear. `owned()` in `services/query.ts`, the
  one gate of every page read, CSV download and download link, decides those
  tags again for the reader through `decideTags` after the dataset decision.
  A tag shown in the clear that is masked for the reader now refuses the read
  with `stored_result_masking_changed`, the field, the tag and a suggestion to
  run the query again, and the refusal is audited with the reader's
  `{unmasked, masked}`. Stored values are never masked again, so a reader with
  wider access still gets the masked values. When the catalog placed its tags
  differently, or changed a tag's policy, since the answer was stored, every tag of the catalog counts as shown in the
  clear, since a column of the answer may have been tagged since. A Cerbos
  failure refuses the read. The recheck, and a page export's, reads the tag
  catalog in one repeatable-read snapshot and gives the connection back
  before Cerbos is asked: read in separate statements, a catalog sync
  committing between the catalog's nodes and the served run's column tags
  could leave a tag on neither, and the answer would read as untagged.
- **Page exports (phase 3b).** Every query of a Markdown export or a PDF or
  PPTX render goes through `queryDataset` with the requester's principal, so
  each is masked, passthrough-checked and audited for the requester. Every
  answer a render stores, query blocks and alert blocks alike, is recorded on
  its `page_export` row by the `page_export_answer` trigger as it is stored:
  its id in `answers`, its decision folded into `masking` (migration 0091, a
  security definer function no role may call; the API writes neither
  column, because migration 0092 limits `api_rw`'s INSERT on `page_export` to
  the request columns `export()` writes, pinned in `grants_security_test.ts`).
  Only a finished file is rechecked, when `get()` in
  `services/page-exports.ts` is about to release it; a queued or running
  export answers 202 and a failed one releases nothing. A tag the folded
  decision shows in the clear that is masked for the requester now refuses
  with `stored_result_masking_changed` on the field `id` and the suggestion
  to export the page again. An answer gone since, by expiry or a size cap,
  a catalog that places tags differently, or answers decided on different
  catalogs, make every tag of the catalog, which spans every pinned and alert
  dataset, count as shown in the clear.
- **Alerts and notifications (phase 3b).** An alert is evaluated per
  principal through `queryDataset`. A metric masked for that principal, or a
  query the masking refuses, evaluates to null and the alert carries
  `masked_fields` naming the metric or breakdown and its tag; a null never
  triggers. Alert checks evaluate every recipient as themselves, so a value
  in a notification is always the recipient's own. A recipient for whom the
  metric is masked gets the withheld notice a recipient without access gets:
  no group, value or change, and so does a recipient whose query the masking
  refused, on a breakdown dimension for one. Each notification keeps the tags
  it shows in the clear in `notification.unmasked_tags` (migration 0091,
  written by `notification_apply`). The inbox's `list()` and delivery review
  decide those tags again for the recipient through `decideTags` and
  withhold the notification on a mismatch; a Cerbos failure fails the read or
  the batch. The admin alert test decides the admin's own tags for the
  recipients' notices and withholds any notice showing a tag masked for the
  admin. The alert source check, `mb_source_<digest>`, is the core's own
  `@aql 1`. The alert service passes the exact name it expects, and only that
  name, referenced bare as a declared metric whose plan output reads no
  column, takes no tag. The query service refuses any other AQL or input
  that holds `mb_source_` anywhere in a name, in any case, alias included,
  with `reserved_source_check` before anfra compiles it. The scan has no left
  boundary, because JSON escapes in input put a letter before the prefix.
  The semantic source reader that `mb check` and the image build use refuses
  a model, dataset or field whose name contains the prefix the same way, so
  no definition in git carries a name the query service would refuse.
- **Left open.** A semantic tag is placed on output columns at the stream
  header, after anfra has started the query but before any row is kept; the
  refusal of a filter or sort on it comes before. A stable
  stand-in hides values, not frequencies. Rotating `AUTH_SECRET` changes
  every hash. A stored answer kept no tag decision before migration 0090;
  such an answer counts as showing every catalog tag in the clear.

Tests: `semantic/row-plan-masking_security_test.ts` (every mask and
aggregates setting against real compiled plans),
`services/query-masking_security_test.ts` (viewer, reader, admin, pages,
CSV, refusals before rows, audit), `services/masking.test.ts`, the
masked measure test in `services/metric-values_security_test.ts`,
`services/query-result-masking_security_test.ts` (stored pages and CSV
rechecked per reader), `services/page-export-masking_security_test.ts` (one
page exported masked and unmasked, a rendered file refused after a role
change, an alert-only export, a poll before the render, an evicted answer)
and `services/alerts-masking_security_test.ts` (null masked metric,
per-recipient notifications, a masked breakdown, a caller using the
`mb_source_` alias, the inbox and delivery after a revoked unmask, the admin
test for an admin who may not unmask).

#### Column policy tags on syncs, 29 November 2026

Spec decision 5, reverse ETL row; record in `docs/decisions/reverse_etl.md`.
The B2 sync decision and the B7 sender move: a sync grant now carries masks.

- **Classification stays in git.** Each field's tags, with each tag's mask
  and round step, come from the root-owned `catalog/syncs.json`, written from
  the deployed commit by `metrics_book.sync_catalog`. A field takes the tags
  its column's YAML declares, the tags the runner's catalog publishes too,
  plus its AML dimension's `policy:` tags; `mb check` guards that every
  column a tagged value reaches declares the tag (explicit column policy
  tags, above). Nothing jobs writes, `catalog_node` included, decides a
  sync's tags.
- **A key is never masked.** A primary key carrying a tag the sync does not
  unmask is refused by `mb check`, `syncTagPlan` and the sender's
  `parse_masks` (`sync.key_masked`): a hashed or nulled key would make the
  destination merge the wrong rows.
- **The API decides before any grant.** Only tags the sync declares under
  `unmask` are asked of Cerbos (`policy_tag`, `unmask`) for its service
  account; a refused one refuses the sync (`sync.unmask_refused`). A `deny` or
  unfit tag without `unmask` refuses it (`sync.field_denied`). The decision is
  committed with the grant and audited as `{unmasked, masked}` on the
  `sync_decision` row in one `sync_decide` call. A refused row also keeps the
  tag refusal `{code, field, value}`; jobs reads only that, by its admitted
  request id, through `sync_refusal`, which reveals the tag names git already
  holds and nothing of the audit history.
- **The grant binds the masks.** `sync_grant.masks` (migration 0093) is
  written only by the security definer `sync_decide`, checked by
  `sync_masks_valid`, readable by the consumer through `sync_poll` and never
  writable by jobs. A send grant must carry its read grant's masks.
- **The sender masks before anything leaves memory.** The sync child masks
  every row before formatting, dlt storage, the request body and a local
  preview. `stack/tests/fixtures/sync_masking_vectors.json` pins the sender's
  output to the API's `maskCell` for every mask and type.
- **A separate key.** Keyed masks use `SYNC_MASKING_KEY` through HKDF with
  the label `metrics-book sync masking`, never `AUTH_SECRET`. Only the sync
  child receives it, `take_credentials` pops it before any library starts, and
  a grant needing it refuses `sync.masking_key_missing` before any row is read.
  Its hashes differ from the API's, so a recipient cannot join synced hashes to
  query answers, and stay stable while the key does.
- **Left open.** A compromised jobs process holds the export reader's read
  power and the masking key, so it can read real values from the published
  mart and recompute the sync's hashes; masking protects the recipient, not
  against jobs. A stable stand-in hides values, not frequencies. A retained
  package keeps the masks it was packaged with.

Tests: `services/sync-masking_security_test.ts` (masked without asking,
unmask allowed, unmask refused, deny and unfit fields, strictest mask, the
grant constraint and jobs write refusal), `services/masking.test.ts` and
`stack/runner/tests/sync_masking_security_test.py` (the shared vectors),
`stack/runner/tests/sync_destination_security_test.py` (no real value of a
masked column reaches the destination or dlt state on DuckDB and Postgres; a
missing key refuses before any read), `stack/runner/tests/sync_environment_names_security_test.py`
(only the sync child receives the key) and the `mb check` refusals in
`apps/cli/tests/checks/sync_definitions_security_test.py`.

#### Alerts evaluated as the viewer

`GET /api/v1/alerts` checks its own credential and accepts 1 to 20 declared
rule names. The alert service uses `QueryService.queryDataset` as the caller
for every current and comparison value. Cerbos decides each query and
`audit_event` records it before anfra reads a row. A rule grants no dataset
permission. Each rule first checks dataset describe and query permission through
Cerbos and records a view decision through the shared audited-read helper.
A hidden rule and an unknown rule take the same dataset lookup and checks,
and are both omitted from the 200 answer. No metric metadata or warehouse
row is read for either. An undeclared expected range refuses before any query.
An incomplete breakdown refuses rather than hiding remaining groups.
The service has no HTTP dependency, so notifications can use the same path
as each recipient. Notifications and follow-up writes are separate work.

A page's alerts block is answered inside the page read
(`POST /api/v1/pages/{path}/read`), not by a second request: the read calls
the same evaluation (`evaluateInRead`) with the rule names the page
definition gives, checked by the route's own schema (`alertRuleNames`), and
streams them as one `{block, part: "alerts", alerts}` line. Every check,
decision and omission above is the route's. The rules' view rows and the
value queries are filed under the read's request id, with a `link_query`
row for each query. The read's rate-limit receipt never reaches the alert
service: each value query pays its own limiter token in `decide`, as through
the route, so the read's 40-query bound and per-dataset batches do not cover
alert queries. An anonymous reader's read answers no alerts. Nor does a
preview or export render's read: for the `report_preview` account or a
`page_export` grant the server plans no alerts, and the render's alerts
block asks `GET /api/v1/alerts`, where the renderer checks its rules and the
datasets its answer names, and an export's grant checks its pinned rules,
sources, receipts and reference date. The read's done line
carries a signed-in caller's timing, so its stage counts can tell a rule
whose primary dataset the caller may describe but whose source check fails
from a hidden or undeclared one. The names come from a page definition the
caller can already read, so the counts reveal no more than that such a rule
is declared and its primary dataset visible.
Tests: `page-read_security_test.ts` ("an alerts block").

### B4: jobs, serve_init and Postgres (`data`)

Record number precision is enforced by the database's existing field validator.
The warehouse load checks that invariant with a named error and uses each
declared scale. Deploy checks proposed declarations through the same database
validator before updating them. Type-row update and key-share locks serialize
deploy with record writes. A refusal preserves the old declarations. Orphan
steps retain the entity used at execution; ops authorizes keys on that recorded
entity and exposes only counts, authorized keys, not-checked reasons and codes.
A last-passed run read resolves and audits its run id after ops authorization.

Crossing: run records, the job queue, the catalog, and the `postgres`
warehouse when it is chosen.

`jobs_rw` can select `record_published`, a security-barrier view owned by
the migrator. It receives no privilege on `record_type`, `record` or
`record_version`. The view exposes the latest version only when it is
shown and its type is published and active. It removes fields absent from
the deployed type. Record id, type, entity key, declared field values,
author and creation and update times are the approved warehouse input.
Period records also publish their attached metric, period start and end,
grain, split dimension and split value. The load projects these as
`_attach_metric`, `_period_start`, `_period_end`, `_grain`, `_split_dimension`
and `_split_value`. Split columns are null for a total.
Records remain data; this grant cannot write definitions or record history.
The trusted worker reads the view with dlt's standard `sql_database` source
and stages rows in its temporary load directory. The existing load child
receives those rows and warehouse credentials, never `DATABASE_URL`.
It projects only the project's declared fields into typed columns and
replaces each type's `raw_records` table. A type with no records gets an
empty table. No published type means no read and no load step.

After publish, `Warehouse.orphaned_keys` anti-joins each published type's keys
against its declared stable key dimension in that run's mart generation,
never its entity display name. The
build lock and existing build credential scope the read. This is internal
maintenance, not a person's data request, and sends no rows out of the stack.
It needs no new grant or Cerbos decision and does not use the sync reader.
Only record keys already held by the records table return. The non-fatal
`records_orphans` step holds distinct counts and the first 100 keys per type;
unpublished types say `not_checked: publish is off`. Ops reads expose this
step through their existing credential, Cerbos and audit checks.
Ops readers see each type's count. Keys require Cerbos `read` on the active
record type and `query` on every dataset returned by the shared
`recordDatasets` helper for the entity recorded with that step. Both decisions
use the records service's shared batch. The ops audit hook records each
`record_read` and dataset `ops_plan_query` decision in `audit_event` before
keys are returned. An audit failure refuses the response.
The no-Cerbos maintenance decision stops being right when the step returns
more than keys, or its output reaches readers beyond ops.

Postgres dlt credentials resolve before reaching dlt's configuration providers.
A URL without a password reaches libpq instead of failing in dlt's resolver.
Libpq may read `$HOME/.pgpass`, and the server's trust rules may allow a
passwordless connection. The load child keeps HOME, which in the runner image
is `/nonexistent` on a read-only root (`stack/runner/Dockerfile`), so no project
file can supply a `.pgpass`.
Project manifests cannot declare `PG*` names, and load steps do not inherit
them, so this fallback gives projects no credential override.

Cloud warehouse settings in stack.yml are validated before image selection.
Chain schedules with a daily run budget are refused when their rounded daily
count across the next seven days exceeds that budget. The installed CLI prefers
its bundled runner manifest over adjacent files when selecting release image
extras. Unknown and non-text warehouse types select no extra; stack.yml refuses
them. Offline dbt stand-ins exercise parsing without real credentials. BigQuery
and Snowflake remain planned until real-account tests pass.

The planned Snowflake adapter holds `WAREHOUSE_SNOWFLAKE_PRIVATE_KEY` and
`WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY` in jobs. A dlt child inherits only
the owner's PEM variable. dbt receives the derived
`DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY` variable. Neither profile generation
nor serving preparation writes a PEM value. Owner and reader identities and
keys must differ. Resolved dlt credentials prevent provider overrides from
changing the configured account. Plain settings refuse Jinja and URL syntax;
the account setting uses account-name grammar, without a URL or port.

Before both dlt and dbt, the adapter checks the configured warehouse's timeout
and resource monitor. A missing monitor includes the SHOW result string
`null`, in any case. The owner role, its inherited roles and PUBLIC may not
have USAGE on another warehouse, or MODIFY or OWNERSHIP on the configured
warehouse. SHOW commands do not select or start a warehouse. The driver and
dlt set session parameters for the timeout and query tag. dbt uses its query-tag
profile field and relies on the guarded warehouse timeout. `mb check`'s
`dbt_dialect` rule refuses
`snowflake_warehouse` configuration and `USE WAREHOUSE` in models and hooks,
including project hooks. Source is reviewed code. These controls catch
warehouse switches; they do not sandbox arbitrary project Python or Jinja.
A dbt model can read its own profile's credential through the adapter's config.
This is also true on Postgres.
The credential rule is in the project's `AGENTS.md` and
`docs/standards/sql.md`: models, hooks and macros must never read, print,
log, serialize or send credentials through Jinja or adapter configuration.

The statement timeout ceiling is 3,600 seconds and the daily chain budget
ceiling is 1,440 runs. Jobs connector processes and anfra
disable cloud platform detection with `SNOWFLAKE_DISABLE_PLATFORM_DETECTION=true`.
Outbound hosts include the account host and OCSP; stage hosts come from
`extra_outbound_hosts`, populated by the operator from `SYSTEM$ALLOWLIST()`.
Fakesnow proves local connector transport and SHOW table handling only.
It refuses SHOW GRANTS. Stand-in grant rows exercise the role refusals.
Neither proves effective
real-account grants, key-pair login, stage loading, dbt builds, session
parameters, stage hostnames, function behavior or case folding.

- Prune has warehouse-owner DROP power. Runner code limits it to objects
  authorized by the reviewed git file `warehouse_drops.yml`, copied root-owned into the jobs
  image at the project SHA; the database role itself has broader DROP power.
  Objects outside its listed schemas and relations are never drop candidates,
  regardless of run history, tags or dlt metadata. Each entry uses
  quoted DROP statements, using RESTRICT where available and never CASCADE,
  after build, publish and catalog succeed at the same SHA under the existing
  locks. DuckDB and Postgres use one transaction per
  entry. A cloud warehouse has no transaction across drops: a failed drop leaves
  earlier drops done and the entry unapplied. The next run re-plans before retrying.
  Pipeline, current manifest,
  compiled-text and warehouse dependency blockers wait without failing chains.
  Unknown tables in a listed raw schema block its whole entry unless dlt's
  `_dlt_version` names them. Within a listed schema, tables named only
  by that metadata are dropped too; metadata never authorizes another schema.
- Planned Snowflake prune drops only reviewed tables and views in the configured
  database. It leaves schemas and reports `retained_schemas` with advice for a
  person to inspect and drop them manually. Snowflake's schema RESTRICT guards
  foreign key references, not nonempty schemas. Unlisted objects, such as stages,
  pipes, sequences, file formats and policies, survive because no schema is dropped.
  It blocks unreadable view definitions, unresolved functions, procedures, streams,
  tasks and dynamic tables, SHOW errors and any SHOW result reaching 10,000 rows.
  SHOW only exposes objects visible to the role. A permission-limited empty result
  can record an empty plan as applied while hidden objects remain.
  There is no prune transaction. A failed drop leaves earlier drops done.
  `_dlt_version` is dropped last among tables so a retry can authorize the remainder.
  Each apply replans once at its start. The shared nontransactional path checkpoints
  before and after each drop, recording completed and remaining statements.
  A retry may only narrow the latest recorded remainder and keeps the first
  warehouse-clock cutoff from `SELECT CURRENT_TIMESTAMP()`. `created_on` from SHOW
  is checked in retry plans and again before each drop. Missing, naive or newer
  creation times block deletion; a future cutoff refuses as `prune_future_cutoff`.
  Stateless pre-drop refusals do not replace checkpoints. Missing, malformed or
  in-flight checkpoints block retry. These checks cannot fence a replacement after
  its metadata read, or a drop already in flight after lock loss.
  Quoted lowercase or mixed-case targets block because drops quote uppercase names.
  Real-account SHOW output and objects in other databases
  remain unproven. See [the warehouse decision](../decisions/warehouses.md).
- Planned BigQuery prune includes hidden datasets with `include_all=True` and
  reads visible view and routine definitions. It issues only `DROP TABLE IF EXISTS`
  and `DROP VIEW IF EXISTS`, with quoted relations. It keeps datasets.
  Table and view DROP statements
  enforce no dependent guard, so text checks are the guard. A routine containing
  `IMMEDIATE` or `CALL`, an escaped identifier, or a routine without a readable
  body blocks pruning. All routine calls block, including readable callees.
  Wildcard table references block matching shard prefixes.
  The list is re-planned once at the start of apply. Each DROP checks the
  Postgres locks, but that check cannot fence an in-flight drop. Retries inside
  `query_and_wait` can hold a request past the check and into another holder's
  run. A dead coordination session refuses as `prune_locks`.
  A permission-limited listing can omit datasets or objects without an error;
  an empty plan can then record `applied`. Cross-project dependents are invisible.
  Hidden datasets can greatly increase the scan: every listed table needs a
  `get_table` metadata read. Any failed metadata read blocks every prune entry.
  Scan scale, quotas, IAM visibility, real creation timestamps and the real
  service's execution and retry behavior for those table and view drops remain
  unproven by the emulator. Real-account validation requires separate
  authorization from Martin; this limit commits him to no run.
  BigQuery keeps empty datasets and drops `_dlt_version` last among tables.
  Before the first drop, the first ready `prune outcome` records `first_attempt_at`
  from the capped `SELECT CURRENT_TIMESTAMP()` warehouse query. Job timestamps are
  bookkeeping only. A cutoff later than the warehouse clock refuses with
  `prune_future_cutoff` and a correction suggestion.
  Missing, naive or future creation metadata fails closed,
  so job-clock skew cannot authorize a newer table or view. Creation time is
  checked in retry plans and again immediately before each DROP. This check
  cannot fence a replacement created after that read.
  Each nontransactional call has a durable checkpoint before and after it.
  Partial outcomes record completed calls and remaining statements, including
  the failed call, which may already have landed. A retry may only narrow the
  most recent waiting step's `remaining_statements`, even if the entry or live
  dlt metadata expands. Shrinking an entry preserves removed targets.
  A lost lock or transport failure records progress when Postgres is writable.
  A dead coordination session leaves the prior in-flight checkpoint; missing,
  malformed or in-flight progress blocks retry. Recovery needs inspection and
  a separately reviewed entry, rather than guessing which calls landed.
  Plans and stateless pre-drop refusals do not replace recorded progress.
  A crash after the first ready outcome leaves a resumable attempt with no
  completed drops. A clock failure before that outcome records only a refusal.
  `IF EXISTS` lets a readable, acknowledged partial attempt finish safely.
- Template install and remove stage files inside the project in a private
  directory under `.metrics_book/state/`. A non-blocking project-directory lock
  excludes cooperating install and remove commands in the same kernel. Docker
  Desktop host and container writers do not exclude each other; never run both
  concurrently. `mb fmt` and `mb templates copy` ignore this lock. An edit saved
  between comparing and landing is silently overwritten. Symlinks at either
  state parent refuse. Cleanup only attempts tempfile names older than an hour;
  staging links are unlinked without following them. The reviewed drop list
  lands first and the template lock last. Catchable interruptions roll back only
  within that process, restoring content and modes while breaking hard links to
  unchanged files. Failed restores retain any remaining backups and name the
  affected project paths. A signal during empty-parent cleanup can leave a full
  landing with a non-zero exit. Staging is mode 0700 and can retain copies such
  as `.env.local` until a later cleanup. SIGKILL and power loss can leave a partial landing; a
  retry reuses the removal entry derived from the old lock. No later process
  restores old bytes. Git records the earlier state. A writer with access only
  to the project's parent can rename or delete the project, but cannot plant
  restoration data beside it. A writer who can change the project itself can
  already change its definitions and reviewed list.
- Pull request review of the list is the proof that permits deletion; the
  runner does not infer ownership. `mb init` ships no CODEOWNERS, so projects
  must configure their own required reviewers and branch protection.
- A person's columns and rows on a listed table are deliberately dropped with
  that table because review of the explicit list accepts their deletion.
- Applied entry IDs are never retried. Restoring application history from before
  an applied entry can permit that entry to run again against recreated objects.
  If the warehouse commits but recording the outcome fails, the runner reports
  uncertainty; the next plan observes absent objects and records completion.

Prune guards against honest mistakes by matching whole relation or schema
identifiers, case-insensitively, in live manifest nodes, non-core macros,
the `vars:`, `on-run-start` and `on-run-end` blocks of
`transform/dbt_project.yml`, every readable text file under
`jobs/` and `pipelines/`, and warehouse view and function definitions. This
includes hooks and literal run_query calls. Physical line continuations and
Jinja comments are normalized in one linear pass. Each file is limited to
32 MiB; a larger file, a symlink or an unreadable file keeps entries waiting.
UTF-16 text is decoded by its byte-order mark. Other text is decoded as UTF-8
with replacement characters for invalid bytes. A NUL without a UTF-16 mark
identifies binary files, which are skipped and named in the plan. dbt core
macros and the active adapter's macros are excluded. A string-body Postgres
function or any DuckDB macro holds every entry even without a name match.
U& SQL forms and an actual E-string opener plus a backslash anywhere in that
text keep entries waiting for a person, including escaped Postgres E strings
with doubled quotes or continued literals. Openers require a token boundary;
quoted words, `'-e'`, `'%e'`, `'Entrée'` and `"menu&"` are not openers.
Model configuration is read from the manifest, so an unused project alias
does not hold a drop.

This matcher is not a security boundary: merged code can already run DROP in a
hook. Hex, octal, unicode and `\N{}` escapes outside E strings, adjacent literals
the parser joins, and names assembled at run time are outside its scope. No
decoding variant is applied. Names assembled from parts, such as 'person' ~ '_old',
or read from a table can escape in a hook or a model's run_query. The listed table
is dropped; a later dbt build may fail, but dynamic readers can leave subsequent
chains green. A person must review these uses before merging the list. No backup
covers the warehouse. Raw tables must be listed by schema rather than as
individual relations, so dlt's stored schema is removed with them. Restore the
pipeline and model definitions and run `mbr run chain` to reload and rebuild;
the applied entry does not run again. Rows the source no longer holds, and rows
a person added, are lost for good.
Prune does not read semantic models. Postgres denies `warehouse_reader` access
to `staging` and `raw_probe`. The worker generates DuckDB catalogs containing
views over manifest-listed marts, but a DuckDB catalog can hold arbitrary SQL.
Preventing steps from supplying or replacing those catalogs is a trust boundary.
DuckDB external access is not a sandbox against a malicious catalog.

- `jobs_rw` writes the graph the api trusts for each node's `datasets`.
  This is an authorization input across B4, not just descriptive metadata.
  Constraints bound its shape; the catalog's readers and membership propagation
  determine its meaning. Reports and terms never widen upstream visibility.
  Tests: `apps/api/src/db/grants_security_test.ts`,
  `stack/runner/tests/catalog/catalog_library_security_test.py` and
  `apps/api/src/services/catalog_security_test.ts`.
- `jobs_rw` on run records, the job queue and the catalog; the `warehouse`
  role owns its own database and nothing in the app database. On the catalog
  `jobs_rw` writes by column: not `synced_at`, the generated `search_tsv` or
  a node's id once made, and it never deletes a sync record or changes a
  count in `embedding_usage`. Constraints, not the job, refuse a node whose
  id does not match its kind, a dataset list with a null, empty or nested
  element, and a dataset that is not in its own list. Visibility is
  `datasets && <allowed>`, never `<@`: an empty array is contained in every
  array, so a node no dataset reaches stays hidden.
- The catalog's search needs pgvector, which is not a trusted extension: only
  a superuser can create it, and `migrator` is not one. The `postgres` init
  script creates it, in `metrics_book` only, as the superuser, at first start;
  migration 0013 only checks for it and refuses an older database without it.
  Existing volumes need reviewed operator provisioning, never a reset of live
  data. App runtime roles api_rw, audit_writer and jobs_rw cannot install
  extensions. Database owners, including migrator and warehouse/benchmark
  owners, can install trusted extensions; their scripts run as the bootstrap
  superuser. Restore's non-owner login lacks database CREATE. The pgvector
  image is pinned by the same
  digest in `stack/compose.yml` and the api's test compose file. Its
  functions belong to the superuser, and the grants-to-public test fails if
  one runs with its owner's rights and public may call it.
- backup_reader can read the whole app's tables, including encrypted
  jwks.private_key; AUTH_SECRET plus that material permits token forgery.
  It cannot connect to the warehouse. warehouse_diagnostics reads raw and build
  tables without write/owner rights; benchmark_owner owns only warehouse_benchmark.
  postgres_exporter's stock pg_monitor can see activity SQL internally across
  databases. Its exporter-only DSN and default collectors confine the exported
  projection, which includes no SQL. These roles are not interchangeable.
- Artifact bundles hold compiled SQL and unredacted run_results messages.
  Only jobs mounts BUILD_ARTIFACTS_URI's root, worker uid 1001, directories 0700
  and files 0600. API must never mount it. Raw and JSON-escaped exact matches
  against known secrets refuse writing; encoded variants can pass. No general
  content scrubber is claimed. The dbt build step records the bundle SHA-256
  and reads detect a swap. Trusted worker code with uid 1001 filesystem access
  and jobs_rw can change bytes and digest; the DB role alone changes history.
  A step can alter a manifest before save_manifest hashes it; bounds and hashes
  do not make step-authored SQL truthful. Future bundle delivery must use the
  API service layer, raw-data authorization and audit, never direct file access.
- DuckDB extract_statements runs on its default connection before diagnostic
  lockdown. PRAGMA import_database can read schema.sql at parse time, before
  the statement is refused. This now runs in the native uid 1000 child and
  reaches child-readable paths, not worker-private bundles/backups/provider
  files. Only fixed errors return. Native isolation limits the old parser
  exposure; statement classification alone is not a filesystem boundary.
- The api never calls into the jobs container. It asks for a job by
  inserting into `job_request`, which `api_rw` may insert and select but
  never update. API inserts name only id, job, args, trigger and requested_by;
  they cannot assert requested_at, taken_at, run_id or completed_at. Taken
  requests require a linked run. `jobs_rw` updates only `taken_at` and `run_id`
  on `job_request`. Neither writer can assert the migration-only `legacy_closed`
  marker; new completed requests still need valid arguments. Explain inspection
  refuses a missing target, including on closed legacy evidence.
  A non-public migrator-owned trigger maintains mutation-job completion from `run`.
  Each of rollback, bench and restore-test admits one non-terminal request through
  partial unique indexes. Chain also admits one non-terminal request; a manual
  `mbr request` duplicate returns `ops.chain_pending`. `mb dev run` maps that
  fixed refusal to `dev.chain_running`, while automatic ticks and dev startup
  coalesce it successfully after transaction rollback. Its upgrade retains the
  oldest request and links later duplicates to new skipped runs, preserving any
  shared original run. Previous running runs with no retained request are skipped
  after relinking, so completion triggers see the current request links.
  Upgrades run with the stack stopped; backfills do
  not inspect run locks or cancel live workers. Before the operational checks
  and indexes, the earlier backfill
  closes incompatible history and duplicate pending requests, retaining a valid
  running request first and otherwise the newest. Finished requests retain their
  original runs; retired pending requests link to recorded skipped runs. Shared
  runs propagate completion to every request, and a linked run counts as taken,
  so the completion trigger and later takers cannot reopen them. Takers also
  exclude completed requests whose legacy taken_at is null. Catalog
  inserts and worker startup share a transaction advisory lock, taken in a
  separate statement before the startup lookup. No table UPDATE grant is needed.
  Every job that starts under the build lock clears orphaned running jobs.
  Chain admission also clears abandoned runs and their requests in its enqueue
  transaction, before attempting the insert.
  A live process that lost its Postgres session also counts as orphaned. Rollback
  checks its locks just before `warehouse.rollback()`; a session lost inside that
  call leaves a window where its switch can finish after another rollback is
  admitted. Session locks do not fence the warehouse switch. A disk request is
  one way to trigger this cleanup; queued jobs still wait for a worker. Rollback
  is taken ahead of queued reads. These controls trust the runner's run
  lifecycle and typed `ops/result` evidence, not arbitrary queue-body rewrites.
- Project `jobs/*.py` modules are reviewed, trusted in-process code. They
  import into the build worker and hold its allowed build secrets, including
  at import time. Their initial environment excludes sync destination and
  sync grant/export-reader names. Execute-only Python and setpriv are intended
  to protect sync worker and sender credential pipes from same-uid descriptor
  inspection. This remains unproven until both Linux proofs in B4 pass.
  The child-step controls below apply to `run_step`, not those modules.
- On Linux, the console entry disables dumpability before importing the heavy
  runner modules. It checks both `PR_SET_DUMPABLE` and `PR_GET_DUMPABLE`, enables
  `PR_SET_CHILD_SUBREAPER`, and reads that setting back. Failure or a missing
  libc symbol refuses startup. Once protection has run, same-uid children cannot
  read that process's `/proc/<pid>/environ`, `mem` or `fd`, or ptrace it.
  Other platforms warn once and provide no Linux process isolation.
  Under env and sops, the secrets entrypoint execs away; sops uses
  `--same-process` and its shell execs `mbr`, leaving no provider parent.
- Jobs runs the worker and scheduler as uid 1001 and project steps as uid 1000.
  The approved sync extension adds a core-only uid-1003 child, not another
  uid-1000 peer. It is not enabled today; see
  [approved sync lane isolation](#approved-sync-lane-isolation-not-enabled).
  Startup retains SETUID, SETGID and KILL, with an empty capability bounding set.
  Shipped commands drop CHOWN and SETPCAP after root bootstrap. A default root
  docker exec retains them and requires operator access to the Docker daemon.
  Step execs clear inheritable and ambient capabilities and change uid; all
  capability sets are then empty. no-new-privileges prevents later gains.
  The scheduler and maintenance children keep uid 1001 with no capabilities.
  Build belongs to uid 1000. The marts root belongs to uid 1001:1000 at mode
  2750, setgid, with no group write: only the worker creates entries there,
  and the default ACL governs them.
- Runner and project jobs images strip setuid and setgid from regular files;
  only the shared build and marts directories retain setgid. Worker reads of
  step output use no-follow directory and file descriptors, bounded to 32 MiB
  and regular files. This covers transform results, manifests and profiles,
  catalog artifacts, dlt reports, serving history and benchmark markers.
  A step can still write false data into its own outputs; it cannot make these
  readers follow a symlink into worker-private files.
- The root-owned Python interpreter and setpriv are mode 0711 in the core runner
  and packaged jobs images. Protection from exec onward remains unproven until
  both B4 Linux proofs pass. The jobs lane has neither CAP_DAC_READ_SEARCH nor
  CAP_DAC_OVERRIDE. The intended coverage includes Python startup imports and
  setpriv before its uid switch.
  For uid 1000 steps launched with the worker's Python, the launcher selects
  a separate root-owned mode-0755 copy in the same virtual environment.
  This covers dlt load steps, bench, the native warehouse child and the
  input-permission checker. dbt console scripts do not match this selector.
  Exec restores that step's self-inspection and its Python descendants' controls.
  Workers, maintenance and sync processes keep the execute-only interpreter.
  Every Compose service sets both soft and hard RLIMIT_CORE to 1, including
  Postgres, the API, restore, the monitors and the warehouse gateway.
  mbr also sets both to 1 in the image entrypoint and `protect_process`.
  This covers readable restore children such as age and pg_restore, which hold
  the backup identity and sandbox credentials and can become dumpable at exec.
  Every mbr process on Linux refuses an inherited hard limit of 0, including
  the root entrypoint before it launches with_secrets.sh or a provider tool.
  Under the env provider (Railway's only provider) every jobs secret is in
  PID 1's environment from exec, so the refusal narrows exposure to the
  interpreter's startup rather than closing it.
  Only non-Linux keeps 0.
  The refusal names RLIMIT_CORE and suggests starting with --ulimit core=1
  (Compose: ulimits: core: 1), or raising the hard core limit above 0 in the
  container runtime or for this login. An unprivileged process cannot raise an inherited hard limit itself.
  The console entrypoint, CLI callback, identity entrypoint, lane reaper and
  sync observer all use that refusal. The observer exits 1 without emitting
  state. Dumpability and descendant containment failures have distinct
  messages; missing /proc task children retain their errno and filename.
  Compose and setrlimit use bytes. Shell `ulimit -c 1` means 512 bytes and does
  not select the kernel's special value of 1 byte.
  Separately, prctl(PR_SET_DUMPABLE, 0) prevents runner core dumps regardless
  of fs.suid_dumpable, for file patterns and handlers alike.
  Descendants cannot raise either limit above 1 without CAP_SYS_RESOURCE, which
  jobs does not hold. Linux v6.8's pipe recursion guard aborts at limit 1 before
  setting any other limit to infinity
  ([coredump.c, lines 591-613](https://github.com/torvalds/linux/blob/v6.8/fs/coredump.c#L591-L613)).
  Its file branch refuses a limit below binfmt->min_coredump, a page for ELF
  ([lines 654-655](https://github.com/torvalds/linux/blob/v6.8/fs/coredump.c#L654-L655)).
  This blocks accidental file and pipe dumps of service memory and credentials.
  The soft limit decides. A dependency calling setrlimit(RLIMIT_CORE, (0, ...))
  reopens the pipe path for its process. For prlimit(2), the caller's real uid
  and gid must match the target's real, effective and saved ids. Such siblings
  can lower each other's limits and already share /proc access when dumpable.
  The hard limit remains at most 1. Linux v6.16's socket
  branch (`@`) ignores the limit without the pipe guard
  ([lines 919-920](https://github.com/torvalds/linux/blob/v6.16/fs/coredump.c#L919-L920)).
  A process that
  called prctl(PR_SET_DUMPABLE, 0) stays undumpable until an exec or credential
  change resets its flag. Linux v6.8's `do_coredump` refuses SUID_DUMP_DISABLE
  before selecting a file or handler. `begin_new_exec` and `commit_creds`
  instead apply fs.suid_dumpable to an exec of an unreadable executable, an
  exec whose euid or egid differs from its uid or gid, or a qualifying
  credential change; value 2 sets SUID_DUMP_ROOT, not SUID_DUMP_DISABLE.
  See [coredump.c](https://github.com/torvalds/linux/blob/v6.8/fs/coredump.c#L553),
  [exec.c](https://github.com/torvalds/linux/blob/v6.8/fs/exec.c#L1371-L1377) and
  [cred.c](https://github.com/torvalds/linux/blob/v6.8/kernel/cred.c#L405-L412).
  Steps exec the readable `python-step` with matching uids and stay dumpable.
  A socket handler, or a pipe handler after a soft limit is lowered to 0,
  receives a dumpable process's memory and environment whatever fs.suid_dumpable
  says. This residual applies to every service, including Node aborts and
  Postgres crashes, rather than only project steps.
  The host collector reports both settings. The doctor's `crash_dumps` check
  fails any host whose core_pattern hands cores to a handler, and `mb verify`
  refuses it as `verify.host_crash_dumps`. A person disables apport and sets
  `kernel.core_pattern = core` and `fs.suid_dumpable = 0` on the host; apport
  rewrites core_pattern at boot while it is enabled. The monitoring alert
  `metrics_book_host_core_handler_enabled` fires after two minutes of a handler
  observation, including a regression after reboot.
  A deployment verified `--without-host-inventory`, such as Railway, is not checked.
  An arbitrary `sh` under the env provider
  can still hold every container secret without `mbr` protection. Project steps
  cannot read it across the uid boundary; other trusted uid 1001 processes may
  still read such an unprotected shell.
  After protection, croniter's `is_32bit` import attempts `file -b` with the
  full runner environment. The image lacks `file`, so that exec fails.
  `file` must stay out of the jobs image.
- The provider key and Infisical identity are uid 1001, mode 0400, mounted
  read-only. Startup refuses a jobs provider file with another owner or mode.
  A uid 1000 step cannot read them or replace their mount points. Only the
  worker's trusted uid can obtain the full set of jobs secrets from a provider.
- A Linux runner is a subreaper. After each step, it kills the step's process
  group and repeatedly kills and reaps leftover descendants, including children
  that double-fork, call `setsid` and close their pipes. Cleanup has a 2-second
  deadline. Once the main process exits, cleanup kills descendants before
  waiting for their inherited stdout pipe to close. A build lane runs one step
  at a time; concurrent `run_step` and `run_pipeline` calls in that lane are
  refused. The approved sync lane may run alongside it only under the separate
  uid and cleanup boundary below. Startup requires Linux's
  per-task `children` file, and failures reading the runner's own `/proc`
  entries fail containment closed. On cleanup failure, including in an exec'd
  `mbr run`, the run keeps the build lock while it attempts to record a failed
  step and run, so no other runner starts a step beside the survivors. It then
  targets descendants with pidfds, then invokes separate unprivileged reapers
  as uid 1000 and uid 1002. Only those reapers broadcast `SIGKILL`; they cannot
  signal sync uid 1003 or the uid-1001 supervisors. Quiescence is checked from
  live process credentials. Unproved cleanup parks the failed lane with its
  locks, even in a project without syncs. After proven cleanup the failed
  interpreter exits. The supervisor proves cleanup again before restarting only
  that lane. It keeps peer lanes and scheduler helpers alive. A parked build
  reports a failed chain through `metrics_book_job_exit_failed`; a parked sync
  reports an unavailable observer through `metrics_book_sync_observer_failed`.
  It retries cleanup every 30 seconds while retaining the session and locks.
  Local macOS runs have no isolated lanes or credential-inspection proof;
  they exit failed after containment failure instead of attempting lane recovery.
  A job can replace or lose a containment exception during cleanup, so the
  first containment failure stays set for the life of the process: `run_step` and
  `run_pipeline` refuse while it is set. Before finishing, a run waits for any
  active step under the same process-wide step lock and checks the failure,
  however its job ended. It takes this route and records the containment
  failure's text. A stray step in a worker that fails after that check is caught
  at the next request's first step. A database, reporting or
  filesystem failure cannot turn the containment failure into continued work; a
  stuck recording delays the broadcast with the lock still held.
  A `SIGTERM` before cleanup proof, including inside `stop_other_processes()`,
  can release the dead interpreter's session locks. The supervisor rechecks
  lane quiescence before restarting it; the peer lane stays alive.
  A session Postgres already ended holds no lock, but a restart of Postgres
  also ends the worker through its own broken connection. Build admission
  rechecks live lane credentials under the lock after session loss. A bare
  worker is not the stack's supervised recovery contract.
  The broadcast runs only on Linux in the container's own PID namespace:
  `descendants.pid_namespace_is_own` refuses the kernel's initial namespace,
  a procfs of another namespace, and any namespace holding a process, init
  included, outside the caller's cgroup. A shared namespace that is not the
  kernel's first, such as `--pid=host` under Docker in Docker or
  `--pid=container:`, therefore refuses too, and any failed read refuses. A dev
  container whose processes all share one cgroup still counts as its own, so
  the broadcast fires there and kills that uid's processes. The initial
  descendant sweep excludes processes present before the step and does not
  traverse a still-live excluded parent's subtree. Broad lane cleanup still
  covers those same-lane uids.
  This does not hide the current step's scoped secrets from another process
  alive during that same step. Step peers still share uid 1000.
  `descendants.LANE_UIDS`, `stop_other_processes`, `lane_reaper.main` and
  `cli.supervise` implement this lane boundary even in projects without syncs.
  Privileged broadcasts and whole-container restart are forbidden lane recovery.
- Supercronic inherits only `PATH`, `TZ` and `MB_RUNNER_REQUEST_SOCKET`.
  Its crontab requests use that Unix socket without a database credential.
  The worker passes its configured schedule names plus `expire_query_results`
  to four handlers. A message has at most 256 bytes and a 100 ms read deadline.
  Only those names are admitted, with empty arguments and a fixed author.
  A transaction advisory lock serializes each job's admission across handlers
  and workers; chain ticks coalesce against any pending chain through the
  database's partial unique index. For other jobs an untaken socket request
  refuses another only while it is younger than the job's `max_wait_seconds`.
  Stale rows for those jobs remain queued for recorded skips and do not
  suppress fresh ticks. When
  `max_wait_seconds` equals the cron period, jitter can make a fresh tick look
  stale, which costs one lost tick and a gap of about 30 s, and never a double
  run. This bounds
  fresh pending rows, not requests per minute when the worker takes them
  quickly. A trusted uid 1001 caller can request a configured catalog job and
  spend embedding money; project steps cannot reach the socket.
  Database connections and statements have 2-second bounds. Clients retry a
  full-backlog `EAGAIN` briefly within their 5-second total deadline. A missing
  worker, refusal or exhausted deadline fails visibly. Transient accept errors
  retry; a broken listener stops the worker visibly. Refusal logs are limited
  to one line per minute with a count; all containers rotate their JSON logs.
  Jobs has a 2048-process limit to bound fork chains and zombies. Sustained
  same-uid floods can still deny service. A person's request without the socket
  keeps its database path.
- The worker's 0700 directory protects the request socket and 0600 crontab
  from project steps. A step cannot read, edit or replace the crontab, forge
  socket replies, ptrace supercronic or the worker, or signal either process.
  It cannot become uid 1001. This closes the scheduler escape and the signal
  route around descendant cleanup. The independent `observe-schedules`
  deadline observer runs only when `VICTORIAMETRICS_URL` is set.
  Project checks validate every cron recurrence. The schema restricts cron
  characters, and the crontab renderer rechecks both before shell input exists.
  Socket requests are marked `requested_by = schedule`, which does not prove cron
  sent them; database credential holders can supply that marker too.
  Pipeline steps can still signal and inspect uid 1000 siblings, change shared warehouse
  files and send their own scoped credentials out through jobs' egress. Trusted
  in-process project jobs retain every worker privilege. This is a uid boundary,
  not a sandbox around all project code. Preview drivers use a third uid, 1002,
  with no groups or capabilities. Their render ends with the same descendant
  sweep and reaping, including detached double forks. They cannot read uid 1000
  or 1001 process environments, memory or file descriptors, or write the shared
  build, marts and backup stores. The unattended renderer boundary is below.
- Outside benchmarks, `run_step` inherits only `PATH`, `HOME`, `LANG`, `TZ` and
  `DUCKDB_JE_MALLOC_CONF` as its base, excluding names declared as secrets. The
  last is the jobs image's DuckDB allocator policy, no secret and reserved from
  projects; sync, action and notification children receive it as a public name
  (`identity.SYNC_PUBLIC_NAMES`), never through the credential pipe. No step inherits arbitrary `MB_*` names.
  `context.py`'s `STEP_ENVIRONMENT_NAMES` is deny-by-default per step kind:
  an unknown kind or an unlisted supplied name is refused. The embed step runs
  in the protected runner, so embedding keys are not inherited by dlt or dbt
  children. After protection they cannot be read from that runner through
  `/proc`; the separate uid also protects provider files and startup processes.
  Load receives the runner-supplied `DLT_DATA_DIR` and
  `RUNTIME__DLTHUB_TELEMETRY`, its package's `SOURCES__<PACKAGE>__*` settings,
  and the warehouse module's load environment. A declared source secret must
  apply to jobs; a secret declared for another container is excluded.
- Before any load child starts, every pipeline package must have a canonical
  lowercase name with digits and single underscores, starting with a letter.
  Uppercase namespace collisions are refused, and `__` is forbidden in package
  names so one package cannot contain another package's environment namespace.
- dbt's environment includes the runner-supplied `MB_RUN_ID`, `MB_RUN_PROFILES_DIR` and
  `DBT_SEND_ANONYMOUS_USAGE_STATS`, plus declared jobs `DBT_ENV_SECRET_*` names.
  The warehouse supplies `DBT_ENV_SECRET_WAREHOUSE_PASSWORD` for Postgres and
  nothing for DuckDB, whose profile attaches the lake by its configured path. dbt never inherits
  `WAREHOUSE_DATABASE_URL`. Only load's environment includes the declared dlt
  credentials and, as needed, `MARTS_URI` or `WAREHOUSE_DATABASE_URL`.
  Embedding keys are read in the runner, not passed to those children. The
  provider files are private to uid 1001.
- A benchmark uses a separate child environment. It includes `PATH`,
  `LANG`, `TZ`, a `HOME` in the run's temporary directory, and `MARTS_URI`,
  `BUILD_ARTIFACTS_URI` and `MB_BENCHMARK_WAREHOUSE_CONFIG` pointing at scratch.
  Load's environment includes the sample source's `SEED`, `SCALE` and `END_DATE`
  settings. On Postgres it also includes `BENCHMARK_WAREHOUSE_DATABASE_URL`,
  while dbt build and lineage get `benchmark_owner`'s password as
  `DBT_ENV_SECRET_WAREHOUSE_PASSWORD` and bounded `PGOPTIONS`.
  No child inherits `DATABASE_URL`,
  `WAREHOUSE_DATABASE_URL`, a source secret or an embedding key, and a
  benchmark child's output is neither printed nor stored. The non-dumpable
  runner and the separate uid protect memory, startup and provider files.
  Other uid 1000 processes alive in the same step can still read its credentials.
- Benchmark scratch roots are worker-owned with mode 0750. Steps traverse the
  root; its build and marts children remain shared, with dlt state under
  marts. Artifacts stay 0700. Clearing inherited SGID lets new serving state
  retain its required worker-owned mode 0750.
- On `duckdb` a benchmark builds its own lake at `build/lake` in the scratch
  root. `LAKE_URI` names the live lake and never reaches the benchmark
  warehouse, so a benchmark cannot restore, build into or compact the live
  lake. The lake step creates that folder closed to the worker (0750 by its
  umask), so the uid 1000 identity removes it, with the same capability-free
  `remove_as_child` that clears load scratch, before the worker removes the
  rest of the root.
- On `postgres`, benchmark isolation is enforced by the server. Provisioning
  gives `benchmark_owner` ownership of only `warehouse_benchmark`. The job
  checks that it has no elevated attribute or role membership and refuses
  to start if the URL names the live database or the role can connect to it.
  `benchmark_control.run` admits one run at a time.
- Benchmark rows share `run` and `run_step` with live runs. The
  `run_bench_check` constraint ties `job = 'bench'` to `trigger = 'bench'`.
  Readers of live evidence exclude that trigger: `servedRun`, the ops top
  report, budgets, `read_manifest`, `read_run_manifest` and `retain`. A new
  reader must do the same. A benchmark writes no `catalog_sync` row or live `artifact_sha256`.
- Benchmark stages stop 60 seconds before the 900-second cap and a timed-out
  child's process group and, on Linux, leftover descendants are killed and
  reaped with the bounded cleanup above. After verifying the run's claim,
  cleanup first terminates only other sessions owned by `benchmark_owner`
  in `warehouse_benchmark`. Autovacuum workers and other roles are left alone.
  Killing a client does not stop its running statement. If SQL cleanup fails,
  scratch stays marked `FAILED` and the control row stays claimed until a person follows
  `docs/operations/benchmark-recovery.md`. A crash or OOM kill can leave both
  scratch and the claim without a `FAILED` marker.
- dlt persists configuration without secret hints in `trace.pickle`. A source
  using `dlt.config.value` for a credential can write its value to disk, where
  another same-uid child can read it. Credentials must use `dlt.secrets.value`;
  process-memory protection does not protect files a source writes.
- The secrets entrypoint unsets `SSLKEYLOGFILE`, `HTTP_PROXY`, `HTTPS_PROXY`,
  `ALL_PROXY`, `NO_PROXY` and their lowercase forms before any provider call.
  The sops child clears them again after decrypting an older secrets file.
  Manifests refuse those names with the entry path and reserved pattern,
  without echoing malformed input that might hold a pasted value.

Runner output masking covers declared values and the credential object's
`private_key`, `private_key_id` and `client_email` fields. It includes standard
and URL-safe base64, padded and unpadded forms, and 64 and 76 column wraps.
Stored base64 values are decoded for field extraction. PEM values with literal
backslash-n are normalized. Base64 of a larger blob containing the key cannot
be reliably masked unless that whole blob is also a declared secret value.
Producers must avoid printing such blobs. Forms under four characters remain
unmasked.

Tests: `apps/api/src/db/grants_security_test.ts`,
`stack/runner/tests/context_security_test.py` and
`stack/runner/tests/test_secret_reach_security_test.py`,
`stack/runner/tests/redaction_security_test.py`,
`stack/runner/tests/jobs/bench_security_test.py`,
`stack/runner/tests/warehouses/benchmark_environment_security_test.py`,
`apps/api/src/services/ops-work_security_test.ts` and
`stack/runner/tests/jobs/test_ops_artifacts.py`.

#### Approved sync lane isolation, not enabled

uid/gid 1003 is reserved for the core sync contract. Renderer uid 1002
remains unchanged. The installed core bootstrap verifies empty capabilities and
groups, no-new-privileges and non-dumpability before importing a sync operation.
Private state validation rejects links, peer-owned ancestors and writable
ancestors. A bounded observer runs as 1003 and returns counts from dlt and fresh
run outcomes, with no package paths or contents. It saves no projection.
Build cleanup uses separate capability-free reapers as 1000 and 1002. Sync
cleanup uses 1003. UID 1001 never broadcasts. Cleanup returns lane quiescence;
parallel dispatch must retain locks until quiescence is proved. After proof,
the failed interpreter exits for lane-specific supervisor recovery.
Build admission rechecks live credentials under the lock after session loss.
No sync worker, mount, destination credential or network is activated here.
The runner adds the explicit `mbr sync-worker --state-uri` entry point, without
wiring automatic startup. Issue 16 must supply release preflight and packaging.
The lane serializes dispatch, protected children and private-state observations
under its own advisory lock. The build worker excludes sync requests. Abandoned
run detection and lock observations select the lane from the run's recorded job.
Only successful live publish steps select automatic work, even when the chain
is still running or catalog later failed. Rollbacks and benchmarks select none.
The installed child derives columns and its model from the pinned definition,
then clears all bootstrap credentials from its environment before dlt or native
operations. It retains only the Warehouse reader login during factory creation.
Destination values are passed directly to the reviewed callback contract.
The parent polls run-lock ownership and the invocation deadline while the child
runs. Cleanup uses the existing uid-1003 reaper before the lane releases locks.
During long invocations, a bounded monitoring send refreshes dispatcher progress
every 60 seconds and reports private-state observation unavailable. It does not
claim healthy cached dlt state while the lane is occupied.
issue 16 owns activation and the end-to-end proofs carried to it; issue 17 owns
the combined integration proof.

`03_sync_roles.sql` provisions `sync_grant_consumer` and
`sync_result_writer` with CONNECT only to `metrics_book`, and
`warehouse_export_reader` with CONNECT only to `warehouse`. The three worker
roles start NOLOGIN, NOINHERIT, without passwords, elevated attributes,
memberships or ownership.
PostgreSQL readiness replays the reviewed script over the local socket on
existing volumes. Use the [manual operator step](../build/reverse_etl_roles.md) as fallback.
Migrator receives no CREATEROLE. Reruns preserve compatible operator-enabled
logins and passwords and refuse incompatible attributes, global or per-database
role settings, memberships or object ownership. Existing object ACLs require
reviews of the app grant migration and retained-run grant lifecycle.
The two sync roles get schema USAGE and only their pinned EXECUTE grants.
The API gets SELECT on four authorization tables. NOLOGIN `sync_owner` owns
the security-definer sync functions, with only their required DML, run-history
reads and helper execution. It has no schema CREATE or table ownership.
Only migrator may explicitly assume it, without inheritance or membership admin.
The audit guard reserves `sync_*` events to `sync_owner` execution.
`jobs_rw` may execute `sync_quota_observation(text)` to read one sync's latest
admission time, rolling 24-hour attempt count and charged bytes only. It retains
no SELECT on quota, grant or authorization-request tables. The stable definer
function is owned by `sync_owner`, with a fixed search path and no public EXECUTE.
Any app login can send a sync_authorization
NOTIFY, which is only a hint, or hold the metrics_book.sync advisory lock,
which blocks authorization and fails closed. Production HBA remains closed to
these identities by default. `mb secrets provision --enable-delivery` prepares
only the reviewed project's role passwords, jobs URLs and names-only operator
override. `05_sender_hba.sh` installs exact role/database SCRAM rules only for
that opt-in. `pg_hba.conf` includes them from
`/var/lib/postgresql/18/docker/metrics-book-sender-hba.conf`, inside PGDATA,
which the server refuses to use unless postgres owns it with mode 0700 or 0750.
Another process in the container cannot create the file first, as it could in a
world-writable `/tmp`. The include name is unquoted, since `pg_hba.conf` reads
single quotes literally and skipped the earlier quoted include as missing. The
script refuses a symbolic link or another PGDATA when
roles are selected, replaces the file atomically as postgres's own with mode
0600, and reloads only when it changed. A separate person-invoked `activate_sender` script checks restricted
attributes, settings, ownership and memberships before enabling selected logins
transactionally. Actions and notifications select only the grant consumer;
result and warehouse export roles require actual sync declarations. Default
init, healthcheck replay and restart never enable LOGIN or change a password,
so operator NOLOGIN stops persist. Passwords enter psql through environment and
getenv with statement logging disabled, never command arguments. The API receives
none. This activation path requires security review before deployment.

The [approved reverse ETL design](../specs/2026-11-10-reverse-etl.md) requires
core-only sync children as uid/gid 1003, all capabilities and supplementary
groups cleared, isolated imports and dumpability disabled with a checked
read-back before sensitive work. Project load steps remain uid 1000 and
supervisors uid 1001. A sync never inherits group 1000's write access.
Its dlt pipeline root and directories are 0700 under 1003. Every ancestor
must be non-writable and non-renameable by uid 1000 or 1002; use a private jobs-only
state mount if the shared build root cannot meet that rule. No API mount or
new network is needed. Linux tests must prove concurrent load steps cannot
read sync process environments/memory/descriptors, signal it, or edit,
replace or forge its pending dlt package. Failure refuses sync startup.

Contain cleanup within each lane. Targeted descendant cleanup may fall back
to a core reaper running as that lane's uid with all capabilities empty:
1000 and 1002 for build, 1003 for sync. Only this unprivileged reaper may call
`kill(-1)` inside the jobs PID namespace, and only after the own-namespace
guard proves every process there shares the jobs container's cgroup. Kernel signal permissions exclude the other lane and supervisors.
A privileged uid-1001 process may not broadcast for lane cleanup. The shared
supervisor keeps the other lane alive and restarts a failed lane only after
proving its descendants are gone; otherwise that lane stays stopped and
alerts. Automatic shared-container exit/restart is not lane recovery.
Test both directions, including fork/setsid escape and reaper failure.

These controls protect the concurrent uid-1000 load-step boundary. Reviewed
project job modules running inside the privileged build worker are still
trusted code and can bypass that worker's authority. Required data-owner
coverage of `jobs/` and `pipelines/` is therefore part of the boundary.
See [B5](#approved-sync-reads-not-enabled) for the separate input read path
and B7 for destination credential scope and egress.

### B5: the marts store

Crossing: the marts, from the build to the served engine.

#### The marts are a DuckLake, 9 December 2026

On DuckDB a mart is a table of a DuckLake the build lane writes. Publish serves
sealed copies of its files. The boundary moved in five places
(`docs/specs/2026-12-09-ducklake-marts.md`, D3 to D5, D14):

- **The catalog is step input.** `lake.ducklake` sits on the build volume, which
  only `jobs` mounts, and uid 1000 writes it. No uid 1001 process opens it with
  DuckDB. The supervisor copies its bytes after checking it is a regular file of
  uid 1000 with one link and at most `LAKE_CATALOG_MAX_BYTES` (1 GiB by default).
  A uid 1000 child parses the raw `ducklake_*` rows with the extension unloaded
  and external access off, and returns them as data. It decides nothing. The
  supervisor checks every field against an allowlist and refuses the rest with
  `publish.lake_refused`: table names, versions, paths, file names, column types
  and defaults, and no delete file or inlined row. The views' schema map is a SQL
  literal rendered from allowlisted names, the supervisor's own type names and a
  default that already cast as a bound `CAST(? AS type)`, then proved equal to the
  bound value by DuckDB before it is used. A step-written type or default that reached the
  views would be SQL anfra runs with file access, which reads anything anfra can,
  its credential tmpfs included.
  Each view also states its row count as `explicit_cardinality`, the sum of the
  catalog's `record_count` for its files. The supervisor accepts each file's
  count only as a whole number from 0 to 2^62 (or none, and the view then
  states none) and writes the sum, capped at 2^62, as an integer it formatted,
  never step text. A false count can only mislead
  DuckDB's join order, which costs time, never rows or access.
- **A build never increments on what a step left.** `lake_prepare` replaces the
  catalog with the served generation's sealed copy, so a catalog a step edited, or
  a build that was never published, changes nothing served or built on later.
- **Served bytes stay sealed.** A generation holds supervisor copies, or
  hardlinks to sealed inodes of older generations, in folders sealed before a file
  lands. A step that rewrites a lake file after its tests reaches only later
  builds. A file a sync reads is always a copy.
- **The marts root has no group write.** It is mode 2750 with a group mask of
  r-x, so a step creates, renames, unlinks and links nothing there.
- **The lake's location is configuration.** `LAKE_URI` must be a `file` URI that
  is not, holds or sits inside the marts, anfra config, build artifacts, load
  scratch or backups folder (`lake.location_refused`). A compose test proves only
  `jobs` mounts the volume it lives in. A benchmark's lake is never `LAKE_URI`'s:
  it is `<scratch>/build/lake`, which passes the same check and which the step
  identity removes (`benchmark_lake_scratch_security_test.py`). The pinned
  extension is baked into the jobs image (B8). Rollback to a run published before the lake is refused with
  `rollback_before_upgrade`.

  The build's own settings are hardened the same way: the supervisor never
  resolves `LAKE_URI` through a link (it compares the path as written and the
  walk to the folder refuses every link), and the parser's reply is bounded in bytes
  (64 MiB), in rows (500,000) and in a row's width, checked as each page arrives,
  so rows that take ten to twenty times their size in Python stay well under the
  jobs container's memory.

#### Approved sync reads, not enabled

Reverse ETL adds a second read path outside anfra: the isolated uid-1003
jobs child reads explicit semantic fields from one published generation with
passed dbt build evidence
through `Warehouse`, after API/Cerbos authorization and decision audit. It
holds a bounded read grant against prune, never a publish lock. Use 90-second
default/150-second maximum leases for 60/120-second preflight plus handoff;
recheck expiry, revocation and source binding before accepting normalized
payload and releasing the lease. An expired lease permits no load.

Require a dedicated SELECT-only warehouse role on eligible retained run relations,
not only served views: no raw reads, DDL, owner assumption or writes. Today's
Postgres `dlt_read_destination()` uses the warehouse owner with a read-only
session setting that can be lifted. That is not the export credential.
An owner fallback is refused without a separate reviewed exception acknowledging
raw-read and destructive owner powers. DuckDB published files are read-only to
the sync uid; future cloud modules must provide equivalent reader contracts.
Until then, BigQuery and Snowflake refuse every sync with `sync_warehouse_unsupported` in `mb check` and `read_published`.
The delivery session also refuses run, resume and preview before admission.
This records a failed sync run step with the registered code, without an
API authorization request, decision audit, read grant or quota reservation.
Admitted syncs still require Cerbos, then transactional `audit_event`, then read.
The API exposes child status codes only from the runner's registered delivery
refusals, generated by `sync_assets.py`. Unregistered labels are suppressed.
Visibility checks precede status reads; hidden syncs still look missing.
The source generation, fields, metadata classification and SHA stay bound to
the API grant. See [B4](#approved-sync-lane-isolation-not-enabled) for process
and package isolation and B7 for direct sending. Root rule 5 now preserves
API/Cerbos/audit authorization before any row is read or sent, including syncs.

The runner now supplies an inert `Warehouse.read_published` contract. A polled
read grant authenticates the saved build bundle and the worker's admitted source
selection. The reader requires a passing model and unfiltered key tests. Native
publication markers bind the full run UUID and canonical manifest digest.
DuckDB publish captures every served mart, including projects without syncs.
The publication marker records fingerprints only for marts a configured sync
reads. A sync added later cannot read that publication: the reader
refuses with `export_not_captured`, or `export_permissions` when the folder was
never granted, and each says to publish a new run.

A child process copies each served Parquet into a new supervisor inode, hashes
only sync-selected copies, fsyncs each copy, and the supervisor renames it into
the pinned generation directory. The supervisor kills the child and stops waiting
when no byte has moved for 300 seconds, so a blocked read or fsync cannot hold publish.
All served files must fit `warehouse.settings.export_max_bytes`, 512 GiB by
default. Free space must cover their logical size plus 1 GiB, because a sparse
source becomes real blocks in its copy. Each refusal carries a stable code, its
field, the measured value, the rule and a suggestion.
These size, space, owner and live-builder refusals also apply without syncs:
every served mart needs the same protection from later build steps.

Private staging keeps a step from opening a copy before installation. A lock on
the staging folder lives as long as its publish or copy child. Worker start,
prune and model diagnostics remove staging nobody holds, and the storage report
counts what remains. They skip names a step planted in the root.

Before the first rename the supervisor sets the generation folder to mode 2750.
The ACL group entry stays, but the mask removes write, so uid 1000 cannot rename,
unlink or create entries there, and the root it sits in gives it no write either. Sync reader, rollback, republish and prune all run as the owner or
through read access and keep working. No step can change a served mart's bytes,
owner or mode, or any name in the generation folder. Entries a step left there
that no view reads stay the step's own. The supervisor can change the copies.
This seal applies with or without syncs. The capability-free owner helper cannot
transfer a builder inode to uid 1001, and the worker has no CHOWN capability. Copying
preserves that boundary and detaches existing builder descriptors and mappings.
Generations an earlier runner published stay as they were until pruned. Rollback
refuses an unsealed folder or unsafe served mart with `export_unsealed_generation`.
It leaves the current generation served and asks for a new build and publish.

Copies belong to uid 1001 at exactly mode 0640 with one link. The marker and
`.marts.json` belong to uid 1001 at exactly mode 0644. A copy therefore cannot
pass as a marker or a marker as a copy. Group readers retain access, and uid 1003
receives read access only on the inodes this publish installed, matched by device
and inode. A writable mapping of the builder inode cannot alter the detached copy.

A supervisor-owned file can still hold bytes a step wrote: capture copies whatever
the builder file holds. The marker records each sync-selected file's size and
SHA256. The reader checks folder mode, ownership, exact file mode, link count and
size before
hashing its open file once within the read deadline. Handoff also rechecks inode,
size, mtime and ctime. The fingerprint attests bytes captured at publication, not
bytes at test time: a step or an on run end hook can change builder files after
dbt tests pass. Publish therefore needs a quiet build lane from before capture
through the read grant. It refuses with `export_build_lane_active` when a uid 1000
process is alive at the start of publish, before sealing and before the grant. It
cannot prove the bytes it captured passed the tests. Older inputs require a newly
published generation.

Republishing a UUID cannot replace recorded fingerprints or restore a removed
marker. Publish records its first attempt in a protected anfra_config receipt,
under a short lock, before copying. An attempt that failed while copying installed
nothing, so a retry runs again and reports what stops it now. Once installation
has begun, a missing marker refuses with `export_changed`. Prune removes the
receipt with the generation and removes receipts whose folder is gone. Deeply
recursive metadata is refused through the normal warehouse error path, so
extraction cleanup still runs and rollback reports an invalid target.
Republishing a UUID with a changed manifest is refused. Typed
batches expose selected columns only. Native row guards, row counts and byte
counts bound the selection. `handoff()` rechecks the pinned input and commits
`sync_release_read` before returning normalized input. A refused, expired or
uncertain handoff returns no input for load, including on resume.

Publish switches serving state without joining lease coordination. Prune holds
`sync_generation_leased`'s application transaction through physical removal and
warehouse commit. Revoked reads retain protection only until their original
deadline. Postgres reads use `warehouse_export_reader`, with SELECT only on
eligible marts a configured sync reads and their publication marker.
Statements are cancelled at the preflight deadline and the server bounds the
entire native transaction. Handoff closes
the native cursor and transaction before releasing the lease. Prune skips
native lock conflicts.
Owner and served-view credentials cannot substitute for that login.

Postgres publication seals runs with eligible marts a configured sync reads
under NOLOGIN `warehouse_publication`. It grants `warehouse_export_reader`
SELECT only on those marts and their publication marker.
The sealed marker records those selected marts beside the run UUID and manifest
digest. Before opening a mart cursor, the reader refuses an uncaptured mart of
a sealed run with `export_not_captured` and asks for a new publish, including
after rollback.
Unprotected runs, including runs published before any sync existed, refuse with
the same code and suggestion based on catalog ownership alone. The reader never
trusts a project-owned marker or reads a mart from those runs.
Older sealed markers without that list refuse with `export_protection_upgrade`,
the mart field and a suggestion to build and publish a new run.
The role inherits `warehouse` only to take ownership; no role may assume it.
Its fixed-search-path definer moves locked, OID-verified tables into a fresh
protected schema,
removes schema, table and column ACLs, and restores SELECT only. It refuses
views, triggers, rules, RLS, inheritance and foreign keys, including incoming
cascade paths. Tables must be logged and use builtin scalar columns without
virtual generation. Expression indexes, partial indexes, extended statistics
and project-owned dependencies are refused. A table's dependency on its own
sealed namespace is intrinsic: pg_identify_object gives a namespace no schema.
Only that namespace OID is exempted; other schema-less dependencies stay refused.
Anything in the schema that an extension holds is refused too, because dropping an extension drops its members
whoever owns them. Mutable type labels and catalog
names cannot change exports. One eligible mart a configured sync reads requires
the whole run schema to meet these publication rules. Readiness uses a
catalog-only search path and a read-write transaction before privileged SQL.

Freeze refuses any isolation level except read committed. Its checks read the
catalogs through the transaction's snapshot, so in `REPEATABLE READ` or
`SERIALIZABLE` they miss whatever was committed after that snapshot. A step
could then seal a table with an expression index it planted meanwhile, and
`ANALYZE` would run the index's function as the sealed owner, which owns every
sealed generation. At read committed each check takes a new snapshot, including
when a `STABLE` caller holds an older one. With that check, project dlt and dbt
logins retain no write or ownership path to the published rows or marker,
including through serving views or default grants.
Every `WarehouseRefusal` message includes `repr(value)` capped at 256 characters;
the structured `value` stays intact and must never hold backend text, credentials
or row values.
Seal refusal text and the stored run failure include `value`: only the driver
class name and SQLSTATE, never backend text, credentials or exported row values.
For MB001-MB007, `value` always has that same two-field shape.

| SQLSTATE | Refused check                                                            |
| -------- | ------------------------------------------------------------------------ |
| MB001    | Freeze requires read committed                                           |
| MB002    | The registered generation identity, digest or reader grants differ       |
| MB003    | The source schema is missing, has another owner or contains a marker     |
| MB004    | The source schema OID changed during quarantine                          |
| MB005    | The source relation OID, schema or name changed before its lock          |
| MB006    | A relation, column or attached object is mutable or unsupported          |
| MB007    | A project-owned dependency or extension holds an object                  |
| MB008    | Prune requires read committed                                            |
| MB009    | Prune's target name, registry identity or protected ownership is invalid |

Prune's MB008 and MB009 refusals carry fixed messages and no row values.
The existing served-generation refusal keeps SQLSTATE 55006 (`ObjectInUse`).
The protected generation registry survives prune. A dropped UUID cannot be
sealed again, so project calls to the bounded prune helper can deny availability
but cannot replace an authorized snapshot. Readers require protected ownership.
Serving and rollback retain SELECT; prune uses the constrained definer.

Prune refuses a generation that a view in `marts` reads, so the prune job
cannot drop the served run even when a step empties `serving.served_run`. A
step can still drop or repoint those views first; see What remains. The prune
job reports that generation as held and keeps it. Prune locks the generation's
tables before that check, and a view needs a share lock on what it reads, so
no serve can point `marts` at the generation between the check and the drop. The check reads catalogs only:
`serving.served_run` belongs to `warehouse`, so reading it as the sealed owner
could run a policy or operator the project planted. Like freeze, prune refuses
any isolation level except read committed, and the runner pins that level for
publish and prune because a step can change the database default.

Only `warehouse_publisher` may execute `freeze` and `prune`. It is a login of
its own, a member of no role and no role's member, so a step logged in as
`warehouse` can neither call either function, `SET ROLE` to it, nor end or
cancel its sessions. It owns nothing, holds no setting and no default
privilege, and the replayed setup refuses the role, and revokes both functions
from `warehouse`, on every existing volume. Its session runs no code the
project controls: it reads catalogs and calls the two functions by qualified
name, never touches `serving` or `marts`, and pins `search_path`, all five
session timeouts and `default_transaction_read_only` in its startup options. It checks
that `session_user` is `current_user`, so a database default `role` cannot
apply. Freeze and prune serialize on a lock of `publication_control.generation`,
which no other role may lock, so no step can hold the registry. A step can
still hold locks on its run's tables, or read a sealed table, which makes a
seal or prune wait and fail; it cannot make either succeed wrongly. The Postgres
build worker holds `WAREHOUSE_PUBLISHER_DATABASE_URL` and runs publish in-process.
The jobs supervisor, the container's starting environment and a
`docker exec mbr run` hold it too.
Trusted project `jobs/*.py` modules run inside the build worker or a one-off
`mbr run` and can use its login to call freeze or prune, unlike dbt and dlt steps.
See the trusted in-process jobs note in [B4](#b4-jobs-serve_init-and-postgres-data).
The sync worker, observer and scheduler lane lists exclude it. Child steps
build their own environment from the project and warehouse child allow lists,
which exclude it even when the build worker holds it. `pg_hba.conf` gives the
publisher a line of its own. Publish seals the
run in the publisher's session first, then serves it in the project login's
session, which pins the same timeouts and read-write mode and bounds each
statement at 2 minutes, so a trigger a step plants on `serving.served_run`
cannot hold publish forever. A run with no mart a sync may read is never
sealed, so its publish and prune open no publisher session. When the publisher
cannot log in, publish and prune refuse with `publisher_login_unavailable`.
The refusal names the variable and the reason read from libpq's message, a
rejected password or a role without LOGIN, never the URL, host or message.
Any other failed connect gets `publisher_connect_failed` with its own reason:
CONNECT revoked by the project login, a full connection limit, a `pg_hba.conf`
rejection or an unreachable server. A publisher URL naming another login or
server, or a session a database default turned into another role, refuses with
`publisher_role`. A failed seal retains `export_protection_required` and its
repair suggestion, with only the psycopg class and SQLSTATE as its measured value.
The database error message is never included.

What remains: `warehouse` still owns the serving views and `serving.served_run`,
so a step can repoint or drop the views, or empty the list, and leave a run
unserved. That costs availability only: no sealed row changes, and the prune
job still refuses a generation a `marts` view reads.

`warehouse` also still owns the `warehouse` database, which two logins do not
change. As database owner it can set `ALTER DATABASE` defaults for every
session, set a connection limit, revoke CONNECT from the readers and the
publisher, VACUUM and ANALYZE sealed tables, probably restore planner
statistics with the Postgres 18 functions, and create trusted extensions.
Each costs availability or plans, not sealed values, while the seal refuses
every kind of user code on sealed tables. It cannot drop or rename the
database, because it has CONNECT nowhere else and `pg_hba.conf` lets it reach
only `warehouse`. Moving ownership to a non-login role is recorded in
`docs/decisions/runner.md`.

Prune's scan for dependent objects skips only the functions
`warehouse_publication` owns in `publication_control`. A project login can
neither create a function there nor give one to that role, so every project
object is still scanned.

The repeat-seal grant check and the prune served check stay as defense in
depth, though steps no longer reach either function. A repeat publish is
refused unless the reader's table grants match the published list exactly. A run
without eligible marts a configured sync reads stays unsealed and owned by
`warehouse`, including when all its eligible marts are unselected. The reader
refuses that schema on owner with `export_not_captured` and asks for a new publish.

The existing-volume role replay installs this boundary automatically. The
replay that creates the registry also records every `marts__` schema already
present, with no run. Freeze refuses those schemas for good. Without this, a
step could change an older generation, drop its marker and seal it under the
digest it was published with. Publishing those generations and any build in flight
during the upgrade refuses with `export_protection_required`: rebuild plain tables
and publish a new run UUID. Reading them refuses with `export_not_captured` and
asks to build and publish a new run. Older generations stay served until replaced,
and prune removes them. Version 0.1 is unreleased, so no released-format migration
is owed.

A project step can make a sync refuse. It cannot make a sync send altered
published rows, because no code it plants passes the seal to run as the sealed
owner. Rows can still change before publish: whatever a step leaves in
a run's schema at that moment is what gets sealed.

The seal starts at publish. It does not cover these cases:

- A step can still change a run's rows between its build and its publish.
- Serving views stay owned by `warehouse`, so a step can repoint what anfra
  reads. Exports read the sealed table directly and are unaffected.
- As database owner, `warehouse` can change database settings. The reader sets
  its own `search_path`, so a planted schema or operator is not resolved. It
  also sets `client_encoding`, `DateStyle`, `IntervalStyle`, `TimeZone`,
  `extra_float_digits` and `bytea_output` inside its transaction, so a default
  cannot change a value. Index only scans and synchronized scans are off there,
  so neither a planner setting nor an earlier scan can change the row order.
- A step can make exports fail: it can revoke the reader's database access or
  take locks on what it owns. The sync then refuses and sends nothing. Database
  defaults for `statement_timeout`, `lock_timeout`,
  `idle_in_transaction_session_timeout` and `transaction_timeout` do not do this:
  the reader, the sync startup probe, publish, prune and the Postgres
  healthcheck replay set them in their startup options, which outrank
  `ALTER DATABASE`. The reader, sync startup probe, publish, prune and the
  healthcheck replay pin `idle_session_timeout` the same way. Publish, prune and the publisher then
  set their own limits.

Read consumption retries only a positively identified pre-write sync_lock
refusal, using the same grant until the earlier admission or preflight deadline. Active quotas,
expiry, cancellation and uncertain database outcomes are never retried.
Each attempt uses at most 1500 ms, further bounded by an existing finite
statement timeout and the remaining preflight budget. It restores the setting.
The original two-second admission and commit handoff remain authoritative.
Expiry preserves the last lock refusal instead of replacing it with missing grant. A retry
cannot renew them, even when the read grant and preflight remain live.

The marts volume root belongs to supervisor uid 1001, group 1000, mode 2750.
Before secrets or project code, the trusted root bootstrap pins the configured
real directory with O_PATH, O_NOFOLLOW and O_DIRECTORY. It accepts only legacy
1000:1000 or current 1001:1000 ownership, changes that inode alone to 1001:1000,
and hands the descriptor to a capability-free owner helper. CHOWN is absent
from shipped children, unlike root docker exec. No recursive changes occur.
Compose runs this bootstrap in serve_init before prepare-serving, then again
harmlessly in jobs. Every root mbr, with_secrets.sh jobs or observer exec repeats
this setup. Serve_init starts with CHOWN, SETUID, SETGID and SETPCAP
and drops every capability before its secrets wrapper or command. Jobs also
drops CHOWN and SETPCAP, retaining only its reviewed worker identity controls.
The owner installs fixed root ACLs: owner rwx, group r-x, a named uid 1003
entry, mask r-x and other none. A volume from before the root lost group write
(mode 3770) is upgraded, and its ACL is rewritten the same way. Default uid 1003 access is always denied.
Existing read access survives bootstrap only when prior ownership, mode and both
complete ACLs match exactly.
Exact ACL writes are skipped, so a root full of user.* xattrs cannot block a
restart. The sticky root refuses user.* xattrs from anyone but its owner.
An initial legacy upgrade first restores owner write at mode 0700, with the ACL
mask closed. It may remove root user.* attribute names on metadata exhaustion,
without reading their values or touching other namespaces.
The root has no group write, so a step creates, renames, unlinks and links
nothing in it, whatever `fs.protected_hardlinks` says.
Entries a step made under the old root (mode 3770) stay the step's own, and root
holds no right to them without DAC_OVERRIDE. So bootstrap removes them in two
capability-free, no-new-privileges helpers on the pinned descriptor. A uid 1000
helper empties each of its own folders: it pins every level with O_PATH and
O_NOFOLLOW, checks the inode and owner, opens it to itself alone, unlinks links
without following them and stops at 32 levels. The uid 1001 owner helper then
removes uid 1000 entries from the root, a folder only once rmdir finds it empty,
and logs a count and up to five quoted names. Every bootstrap does this: jobs and
serve_init starts and every root mbr, with_secrets.sh jobs or observer exec. What
stays, of any owner but the supervisor, refuses start unless
`fs.protected_hardlinks` is 1, as before.
A step can still fill the
build volume, where the lake lives. Publish builds a generation in private
staging and seals every folder before a file lands in it. Steps cannot add,
rename or remove entries in a generation, rewrite or chmod a served mart, or
chmod the folder. Every served mart is a supervisor-owned copy or a hardlink to
one, including marts no sync reads.
They cannot chmod the root, change its access or default ACL, or give the sync
lane root traversal.
Anfra retains group read and traverse through its read-only mount.

On sync-enabled DuckDB, startup installs default deny, closes older inputs,
then grants uid 1003 root read and traverse. The supervisor closes its own
unconfirmed folders; a capability-free uid 1000 child closes builder-owned
folders without a uid 1003 entry and loose root files. Existing folder grants remain.
Pinned O_PATH descriptors and /proc/self/fd ACL
operations allow closure of mode 0000 inputs. A full builder ACL falls back to
removing all group and other mode bits. Foreign unrepairable inputs refuse
activation with their path, owner uid and a repair suggestion. The child timeout
grows with the listed entry count, and repeated starts converge.
Publish grants uid 1003 read and traverse on its generation folder, and read on
the captured Parquet and publication metadata it installed, matched by device and
inode. The supervisor verifies the folder and exported files before switching.
Catalogs and anfra's manifest remain in worker-owned anfra_config, mode 0750,
group 1000, so uid 1003 cannot list them. The configured marts store requires POSIX ACL support even without syncs;
bootstrap refuses unsupported filesystems. Ineligible marts and the build database remain unreadable.
A failed publication closes unconfirmed input access unless the manifest moved
or a switch was attempted and its outcome cannot be read. Refusals before the
switch attempt preserve the original error. Confirmed retained inputs keep access.
A planted symlink or unreadable .marts.json refuses
publication before the grant. An unreadable manifest after a failed switch
reports publish_outcome_unknown and preserves access without claiming serving.
A failed revoke raises a chained WarehouseError containing the original error and export_revoke_failed. The folder grant follows durable preparation, just before
the switch. Container startup and every build worker restart close supervisor
grants absent from served.json, retired.json and the selected manifest, under
the serving lock and before claims. Each pass logs the number closed.
Older confirmed publications keep access until pruned, for rollback and requests
naming a source_run_id. Existing folders whose protected publication record was
already discarded are closed without refusing startup or trusting their marker.
A sync naming one fails closed. Publishing a new run restores delivery.
Enabled publication verifies
the root grant and default deny entry; missing ACLs refuse before serving and a
trusted bootstrap restores supervisor root controls before activation. Private
benchmark stores receive no export ACL.

#### Current serving controls

A reviewed drop entry never drops marts, marts__* schemas, serving catalogs or
marts Parquet. Prune uses one transaction per reviewed drop entry in the
selected warehouse where the warehouse is transactional; the planned cloud
adapters use the checkpointed path described below.

| Crash boundary                | What remains readable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Planned Snowflake schema swap | Staging uses `MARTS__STAGED__<32 HEX>` from the validated publication job UUID. The worker checks the publication lock immediately before the switch and before each drop. A lost writer can still complete one in-flight flip or drop. No conditional swap was found in Snowflake's public [ALTER SCHEMA documentation](https://docs.snowflake.com/en/sql-reference/sql/alter-schema). Its run can remain served until the next publish. A lost writer cannot record a passed step after detected lock loss. After a crash, lost lock or failed cleanup, staged views stay readable by the reader role until the next publish or rollback holds the lock and cleans stale owned stages. Before SWAP these can be unpublished views; after SWAP they can be replaced views. Cleanup excludes foreign schemas and the current holder's own stage. A stage that lands after the cleanup scan needs a later lock holder. Read sessions never clean staging. anfra's compiled SQL names only relations of the reviewed AML, which names `MARTS`; a passthrough could once run SQL text naming any relation the reader can read, and since 2026-12-06 the api accepts a passthrough only to a function that reads nothing but its arguments and refuses a compiled plan calling any other (`passthrough_not_allowed`). SWAP atomicity, grants and SWAP grant transfer remain unproven until the real-account run. `schema_owner` is unproven: the stand-in substitutes `BUILDER` for fakesnow's `SYSADMIN`. Marker reads use SELECT and do not depend on `VIEW_DEFINITION`. |

Passed non-bench `publish` and `rollback` steps in Postgres `run_step` are the
only publication history for this planned adapter.
Project steps have no Postgres login, but hold the warehouse owner key and can
forge the marker that reconciliation records as history.
For a marker without a run row and a latest passed build, reconciliation records
`marts: []`, so that run cannot become a rollback target.
A forged old marker can truncate replay history and let retention drop newer run
schemas; that owner key could already drop those schemas directly.
A forged marker naming a real, latest-passed-build run that was never published
lets the marker's relations choose its marts.
A planted `SECRET` relation can then serve on rollback; a planted name missing
from the run schema can refuse the only target until the next publish.
Both are within the warehouse owner key's existing reach.
Planted warehouse history schemas and rows have no effect.
The marker returns exactly one valid run ID in a schema owned by the configured role.
Reads truncate newer replay entries when the marker names an older known run.
An unknown marker goes on top; neither read writes history.
Before switching, publish reconciles an older known marker with a passed rollback
step, or an unknown marker with a passed publish step and marts from its relations.
Both carry `reconciled: true` and close any saved rollback intent.
A reconcile row's `published_at` is its reconcile time, not the original switch time.
A crash after reconciliation leaves the next publish nothing to reconcile.
Republishing moves a run to the front once; a recorded rollback discards newer runs.

Retention runs after the passed publish step is recorded.
A drop failure warns and records failed retention with only the exception class;
the publish stays passed.
After recording a rollback, a separate cleanup step drops only its owned job stage.
A cleanup failure warns and records its exception class while the rollback stays passed.
Lock loss after the rollback transaction commits only warns during cleanup;
it does not make the committed rollback uncertain.
The lost lock can prevent recording the cleanup failure, leaving its stage readable.
Nothing consumes these failure classes yet, so schemas can accumulate without an alert.
Retention keeps the marker, the published run and `kept_after` replay history.
Only owned, correctly named run schemas and owned staging schemas are dropped.
No warehouse history survives independently of a Postgres restore.
Stop writers and restore Postgres before the next flip.
Rollback can use only the restored history and refuses a target whose run schema
has gone; publish can reconcile the current marker and proceed.

The connector's network retry budget is twice `statement_timeout_seconds`.
Both the statement and queued statement session timeouts use
`statement_timeout_seconds`. Snowflake [documents the statement timeout as
including queue time](https://docs.snowflake.com/en/sql-reference/parameters#statement-timeout-in-seconds).
Marker reads assume connector error number 2003 or SQLSTATE 42S02 identifies a
missing object; other connector errors receive a retry refusal with their class
and no rename advice.
Error number 2003 also covers "not authorized", so losing a privilege can
receive rename advice.
Real account error classification is unproven.
Queue timeout enforcement, network retry timing and cancellation remain unproven
until the real-account run.

Prune never drops marts, marts__* schemas, serving catalogs or marts Parquet.
DuckDB and Postgres use one transaction per reviewed drop entry.
The planned cloud adapters use the checkpointed nontransactional path above.
The warehouse commit and app evidence write cannot be atomic together.
An empty publish requires the run's hash-checked manifest to prove no project
model, enabled or disabled, and no model file; any mart in its schema/directory
refuses it. It does not evict the newest non-empty rollback target. Once served,
removed relations fail as missing, never as an empty answer. Rollback requires
real marts. Serving now switches protected per-run catalogs rather than the
older serve.duckdb file. serve_init takes the serving lock; the worker's build
lock is a separate boundary. Closed-period drift has no automated mb verify
guard in Phase 7.

- Preview bytes cross through Postgres `report_preview`, never a shared
  file. Its primary key is `(report_path, role, theme)`. CHECKs require a
  `.html` path following the catalog's rule, without `..`, control characters,
  backslashes or empty or dot segments, a role matching the project format's
  `^[a-z][a-z0-9_]*$`, light or dark theme, the PNG signature, at most 5 MiB,
  a lowercase 64-digit SHA-256 and a finite AD render time at most one hour
  ahead.
  `run_id` references `run`. `jobs_rw` has SELECT, INSERT, UPDATE and DELETE
  to remove obsolete previews; `api_rw` has SELECT only. PUBLIC has no access.
  `backup_reader` holds MAINTAIN, not SELECT, as for query results. The backup job
  excludes `report_preview` data with `--exclude-table-data`; classification
  tests guard that exclusion. The renderer removes obsolete
  reports and roles after a complete passed batch and upserts one current row
  per key in a transaction after decoding the PNG. A failed render keeps the
  previous PNG. No mount or network changes are made for the read route.

- The kit render (`kit_preview`, `mb kit preview`) shoots one page or report
  with the same confined render child, identity, account and audience role
  as stored previews, in the dev stack only. It refuses unless the dev
  overlay's `KIT_PREVIEW_URI`, the `env` secrets provider and a localhost
  `PUBLIC_BASE_URL` are all present, and its only output is the project's
  `.metrics_book/state/kit-preview/<kind>-<target>/`, a bind mount only that
  overlay adds: a folder name holds no separator or dot segment, the folder
  and files open without following links, each file is created new
  (`O_EXCL`) so a planted link or hard link is refused rather than
  truncated, and nothing goes to Postgres. The job sets both folders to mode
  0700 when its uid owns them. A Linux bind mount keeps that mode; Docker
  Desktop's file sharing ignores owners and modes, so on a Mac or Windows
  host every uid in the jobs container can write the folder. It holds only a
  local dev stack's PNGs and measurements, the render child writes nothing
  there, and `mb kit preview` refuses a link anywhere under
  `.metrics_book/state/kit-preview` (`kit.preview.symlink`) and reads
  `measurements.json` without following one, as data. The sizes are a fixed
  list of four, refused otherwise by the job and by its PNG check. The
  database holds a requested job's arguments (`ops_job_args_valid`,
  migration 0115): the `manual` trigger, only `target` and `sizes`, the
  target to the job's pattern with no empty, `.` or `..` segment and at most
  200 characters, and sizes from the four; the job checks them again because
  `mbr run kit_preview --args` has no request row. The measuring script is
  `kit_measure.js` from the image; no request field can carry a script. The
  child returns PNG bytes and facts (numbers, colours, selectors); the worker
  decides the findings, keeps only selectors of tag names, ids, class names
  and `:nth-of-type(n)`, and redacts console lines as engine errors are
  (secrets, the token, URLs, key=value credentials, quoted users, paths,
  addresses and ports). The child sends a console line whole or as a fixed
  note when it is over 16,384 characters, never cut, and the worker redacts
  before it cuts, so no part of a secret straddles a cut. A finding's owner
  decides whether it refuses, and a frame cannot choose it: a frame's facts
  are built in its own JavaScript world, so the worker sets every fact of a
  report or custom block frame to `project` and decides `frame`, `child` and
  `unmeasured` in its own loop, and an unmeasured frame always refuses. The
  script runs in a CDP isolated world created for each frame, found through
  the browser's frame trees, out-of-process frames included, so a report's
  or custom block's script that patches `querySelectorAll`,
  `getComputedStyle` or `getBoundingClientRect` changes nothing the script
  reads, and one that replaces `console.error` is a `kit.render.error` of
  whoever draws that frame; a frame no world reaches stays unmeasured and
  refuses.
  The specimen (`mb kit preview --specimen`) adds exactly two navigations to
  the renderer's allowlist: `/kit-preview?theme=light|dark`, the page
  preview's build at its own path, served only to the `report_preview`
  service account (a page export token and an anonymous visitor are
  refused), which draws the kit with fixed text and loads only its build's
  assets and the public brand files; and `/sign-in` with no query, opened
  without the preview credential, as anyone opens it, at
  `PUBLIC_BASE_URL + "/sign-in"`, the origin its unchanged content policy
  names, which loads only its brand files. A request to exactly that origin
  (scheme, host and port, no userinfo; a `PUBLIC_BASE_URL` with a path,
  query, fragment or userinfo opens nothing) is checked against the
  specimen allowlist on its own path, then fetched from the api's internal
  origin at the same path with no credential and no redirect followed, and
  fulfilled. Only that origin is rewritten, only to the api, and for the
  specimen only for the sign-in (a report or page preview's rewrite keeps
  the stored previews' checks); every other origin, another port, scheme or look-alike host
  included, meets the guard as before, so neither a redirect nor a link the
  page names reaches another host. Neither may load a data, query, catalog, record or
  report route, the other's page, a look-alike (a trailing slash, a dot
  segment, a second query) or a percent-encoded form of any path; a page or
  report render never opens either. No public path is added. A
  console line is the core's only when a CDP session on the page saw it
  logged from the main frame's own context, matched by the browser's
  timestamp, and only for a page target; never by its text or a URL, which a
  script can rename with `//# sourceURL`. `mbr request --args` is accepted
  for `kit_preview` alone. Tests:
  `kit_preview_security_test.py` and `ops-evidence_security_test.ts`.

- Model row previews are collected in the build lane, bound to both the
  serving run and catalog generation, and replaced with the catalog graph in
  the same transaction. The API returns a retryable `model_material_busy`
  response while an exclusive build-lane writer holds the lock. The fixed
  profiling job shares that lock with readers and cannot publish or prune.
  A preview with a superseded publication or deployment is unavailable. Every
  request requires `describe` and `query` on all contributing datasets and
  refuses any unknown or row-scoped dataset. The response is `no-store` and
  contains only the approved fields and a capture timestamp. Anonymous
  previews require the existing
  synthetic sample build and runtime locks and the core's reviewed sample
  field list. Normal projects must explicitly opt in each model and field.
  The API records its decision in the audit log. Backups keep the schema only.

- Two volumes cross B5. `jobs` and `serve_init` write `marts` and
  `anfra_config`; anfra mounts both read-only. The ordinary disk-backed config
  volume holds the manifest, serving catalogs, empty typed views before a
  first publish, history, switch intent, retirement timestamps
  and lock, never a password. For credentialed sources it also holds the template,
  marker and a symlink to anfra's private tmpfs file, without a credential value.
  The writer is the serving worker, uid 1001; a project step, uid 1000, cannot
  write this volume on a current image. That writer chooses the permitted reader
  name and connection host. Both reader names are also scoped to jobs; the configured
  warehouse's reader already runs there with egress and that reader's authority. Anfra's renderer grants no access to
  another environment variable. A source without a credential removes stale
  markers and templates before the next start. `api` mounts neither.
  The image's root-owned `/repo/.anfra` marker is used when the shared marker
  is absent. Both routes apply the same snapshot, reader-name and YAML guards;
  a missing reader refuses startup. Before writing, the renderer requires a
  non-symlink directory owned by anfra's uid, mode 0700, on tmpfs.
  Compose gives only anfra this mount; the guard cannot prove exclusive use.
  Before any child, the renderer removes `GOOGLE_*`, `GCLOUD_*`, `GCE_*`,
  `CLOUDSDK_*`, `SNOWFLAKE_*` and `AWS_*`, including their `ANFRA_*_ENV_`
  sidecar overrides. No name in these families needs to pass through: the
  selected reader comes only from its paired `WAREHOUSE_*` name. This blocks
  environment-directed default credentials and metadata endpoints. The pinned
  BigQuery connector requires explicit JSON before client construction. An
  offline control with a synthetic ambient credential file still refuses the
  missing field, without falling back. Scrubbing is defense in depth; the private
  home tmpfs and network isolation also constrain file and metadata fallbacks.
  The worker reaches config through `ANFRA_CONFIG_URI` and replaces the complete
  manifest by rename within that volume.
- DuckDB publishes `serve-<run_id>.duckdb` with views pinned to that run's
  Parquet directory. Only the manifest's connection path switches. Existing
  pooled connections keep their original run until its retention grace expires;
  new requests use the new path.
  Before a first publish, its catalog holds empty views typed from dbt contracts.
  Redeploy refreshes them without writing stub Parquet.
  Rollback selects a saved non-empty run's file.
  Retention keeps the last three runs and newest non-empty rollback target.
  After a run stops being served, its data and serving catalog survive at least
  five minutes, including unpublished, expired and rolled-away runs. Readers
  must finish within that grace period; an old pool connection is not protected
  indefinitely. Publish and rollback remove expired and orphaned catalogs only;
  they delete no run folder. The prune job's generation pass removes a run folder
  outside the kept runs, with its catalog, once its grace period has passed, and
  skips a generation a sync read lease holds.
  A folder under marts that no served run owns ages from its `st_ctime`, which a
  step cannot set back. A build holds the build lock, so no retention pass runs
  beside it. A run that lost its lock keeps its folder until that age passes, and
  publish refuses that run in any case.
- A compromised worker can now replace anfra's data-source manifest, redirect
  queries to another readable file or internal database, or stop serving.
  It can also replace SQL catalogs with views that use DuckDB external access
  to read files available inside anfra's container. No catalog SQL sandbox is
  claimed. This can expose information readable by anfra's uid.
  It cannot change anfra's image, semantic definitions or read-only mounts.
  The YAML manifest is connection data; the serving catalog contains SQL that
  anfra executes. Protecting both is required. anfra's
  [documented schema](https://anfra.ai/docs/local-dev/data-sources) gives DuckDB
  a path only. The pinned-image probe checks shell syntax and YAML object tags
  without executing them. anfra's closed core still limits source inspection.
- The serving boundary holds only after `anfra_config` is owned by uid 1001
  and group 1000 with directory mode 0750. Group 1000 holds anfra, the worker
  and steps; uid 1002 and the sync uid 1003 cannot list or read it. Jobs and
  prepare-serving refuse an owner other than their own uid or a mode another uid
  can write, with a structured `serving_directory_unsafe` refusal. Only a
  worker-owned directory at the old mode 0755, setgid allowed, is set to its
  own group and 0750 at start. Any other mode, a config path that is itself a
  link and a folder inside marts are refused before anything changes, so a
  misconfigured path such as a private backups volume is never opened to group 1000. Jobs waits for serve_init to complete. Unsafe old volumes must be
  replaced by fresh private config volumes; no handoff adopts their files. A
  new image alone does not change an existing volume's ownership.
  All trusted SQL catalogs and control state live there, outside uid 1000's
  marts parent. Catalog reuse checks owner and regular-file status; atomic
  writers use random names and exclusive, no-follow creation. Manifest,
  catalog and control files are 0640, including with the worker's 0002 umask:
  anfra reads them as group 1000. Manifest
  staging starts at 0600. Any uid but 1001 lacks write access. The worker and
  `serve_init` use uid 1001; project steps use uid 1000 with no capabilities.
  Aliases and rename do not bypass ownership. Uid 1000 cannot delete or replace
  a serving catalog because it cannot write the protected parent directory.
  Changing an old file's owner would adopt untrusted SQL, so no handoff procedure
  is provided. A protected manifest must be a regular worker-owned file with
  one link and name a
  read-only `serve-<run>.duckdb` in this volume, or an unpublished fallback
  `serve-empty-<run>.<nonce>.duckdb` with the run identity and UUID nonce validated. A legacy manifest refuses with
  `serving_manifest_unsupported` and a suggestion to start unpublished and publish
  a successful run. The manifest alone selects the run. A planted `marts/current`
  is ignored even when no manifest exists, so a step cannot choose a startup run.
  `.serve.lock` is 0600, set on every open, because `flock` needs only a read-only
  descriptor: at 0644, uid 1000 could hold the lock and give publish, rollback and
  redeploy `serving_lock_timeout`. The real-image attack probe measures the refusal.
  The scheduler and the backup children keep uid 1001 without capabilities.
  The real-image `worker_write` route proves a backup child can replace the
  manifest; sharing the worker uid gives it filesystem authority beyond the
  backup directory. It holds no capabilities, gets only the environment its job
  passes, and runs no project code. The restore service has no serving-state
  mount. No Landlock or minimum kernel is needed.
  A project step cannot change sealed served Parquet or create, unlink or replace
  names in its generation folder. The real-anfra test requires errno 13 for writes,
  unlink, symlink and FIFO creation as uid 1000, with unchanged regular files after
  each attempt and published answers after each probe. The FIFO attempt must leave
  core.query answering within its request timeout. Planting catalogs, history, links or
  staging names cannot change the SQL anfra runs; answers stay the same after uids
  1000, 1002 and 1003 try. Unpublished folders remain step-writable, so the worker
  treats their `.marts.json` as untrusted, refusing a link, a FIFO or anything but
  a list of plain names. Generations published by an earlier runner retain their
  old permissions until pruned; the seal does not retrofit those files. While such
  a generation is served, a step can still change its Parquet and so the numbers
  returned, replace it with a link that anfra opens only as Parquet, or put a FIFO
  in its place so queries wait with no answer. The next publish serves a sealed
  generation and ends that. No test covers a legacy generation.
  Before a first publish, `explain` allows files only under the protected config
  volume's `.unpublished` path. That directory need not exist. DuckDB refuses
  step-written Parquet and FIFOs under marts before opening them. Empty mart
  views still plan. After publish, the served run passes the plain-files check
  and the connection allows marts, as the pinned Parquet views require.
  The worker does not wait on a FIFO in marts: publish, rollback and `serve_init`
  refuse anything but a regular file, and `explain` and `explain_model` check before
  they open. The check also refuses a folder it cannot list: a step can make one
  mode 0711, which DuckDB still passes through, and with a FIFO inside, `explain` hung
  past 15 s before this check.
  Native reads of step-written files moved to a uid 1000 child on 7 November 2026. The five routes are `prune_session`, `explain_model`, Parquet schema
  discovery for `_replace_serving`, `explain` over served Parquet, and dlt source
  schema restoration. Pruning keeps its reads, view dependency analysis,
  schema-history decoding and writes in one transaction in one child.
  A read-only prune replays a regular WAL without removing it. A write prune
  commits it into the build file and removes it. Both now use the step's uid.
  A partial build needs no carry-over: the lake keeps the marts dbt skipped, and
  the generation links their sealed files. A mart missing from the lake is
  refused (`PARTIAL_BUILD_MART_UNSERVED`), and a link, FIFO or foreign file a
  step plants where a lake file belongs fails the run
  (`partial_build_security_test.py`). Publish copies and seals what the lake
  holds as it does any run's. A `state:
selector's baseline manifest comes from the worker-private, digest-bound
bundle of the served run, and only when that run published a full or
`state:modified+`build, that build is the latest the build file has seen
(no build recorded after it and no chain stopped mid-run since), and it read
the same`dbt_project.yml`, `packages.yml`and`dependencies.yml`. It is written into
the run's shared temporary directory, where the step reads it; that step's
project wrote it. A partial build that skipped a mart a sync sends is refused
(`partial_build_synced_mart_skipped`), so a sync's evidence is always its
mart's own build and tests.
Selectors reach dbt only from `mbr run --args`inside the jobs container, as
one argv element each in dbt's selector syntax.
The worker still opens catalogs it authored in protected config. It never
adopts a catalog produced by the child. It creates Parquet views using a
temporary macro with a bound explicit schema, without binding the file.
Schema replies admit only plain column names and a closed set of canonical
scalar types, decimals and their supported array forms. A child cannot supply arbitrary type grammar to
the worker's native binder. Invalid Unicode replies are refused there too.
The macro is temporary. The persisted view uses ordinary`read_parquet`.
The child shares the step launch, identity and descendant cleanup route.
`serve_init`uses that route without a run row. Its environment names only
PATH and the disabled dlt telemetry setting; Python can add LC_CTYPE.
The real-image parser compromise stand-in measures uid 1000, CapEff zero,
EACCES writing a worker-owned 0644 catalog and EACCES reading a worker-owned
0600 file. A catalog remains readable by the child through group 1000.
Prune sessions have a named 600-second limit for metadata refresh, dependency
checks and commit in one transaction. Other native sessions have 30 seconds.
A benchmark deadline can shorten either limit.
The deadline covers request writes and reply reads, including native code
blocked on a FIFO. Cleanup kills and reaps descendants through the existing
containment route, with its separate two-second limit. Failed containment
remains fatal to the worker. Requests and replies are bounded to 4 MiB.
Replies have strict operation-specific shapes. Duplicate JSON keys and
non-finite constants are refused. A crash, kill, oversized reply, malformed
reply or deadline produces a coded refusal with field, value, rule and
suggestion. Child diagnostics never enter the worker's log.
A child can lie within its reply. A pruning lie can change which reviewed
drop candidates the worker attempts in the step-writable build file.
An explain lie can change a displayed plan. A source catalog lie can change
source metadata, restricted to source, resource, raw table and raw column
records under the requested packages. A Parquet schema lie can refuse a
publish or misdescribe a view. None grants authority beyond the build data
and metadata a step already controls. Catalog SQL and selected serving paths
remain authored by the worker.`refuse_unsafe_build_file`still rejects links and FIFOs at the build file,`.wal`, `.wal.checkpoint`, `.wal.recovery`and the`.tmp`tree. Load, dbt build and dbt docs
children have no operation deadline, so these checks prevent a planted FIFO
from holding the build lock through the next step. A swap after a check can
still deny service. The worker kills step descendants between operations;
an old worker that lost its database locks remains a race limit.
The`.tmp`walk runs only before an unbounded step launch. Native routes do
not walk it in the worker. Spill stays enabled because dlt 1.31.0 sorts schema
history without a LIMIT. The real-image spill test uses a low memory limit
and a large sort through`RemoteConnection.execute`. Its unplanted control
measures spill bytes. Plants at `.tmp`and its spill file meet kernel
permission refusals and leave the protected config byte-identical.
Pure-Python readers stay in the worker as bounded, untrusted input. They are
load resource reports; transform results, manifests and profiles; catalog
dbt artifacts and sqlglot over compiled SQL;`.marts.json`and`read_marts`;
and the benchmark's AML, term and report readers. Their file reads use
`read_file`, which rejects links and non-regular files and caps reads at
32 MiB. The readers check the shapes of consumed fields. The child's reply
also needs JSON parsing in the worker, so this design does not remove that
class of parser. The benchmark's shared project root remains replaceable
by a step. Bounded reads do not make its contents truthful or immutable.
This design ends if a native parser returns to the worker for step-written
files, a child needs the worker's identity or secrets, or the process and
descendant deadlines can no longer be enforced. Such a change needs a new
boundary decision and security review.
A project's own `jobs/<name>.py` is a different class: it runs inside the worker
  as uid 1001, with all its privileges, including serving state, but it is reviewed
  code that reaches production only through a pull request. Martin decided on
  2026-11-03 that it stays in the worker for now.
  The single compose jobs definition also gives Postgres jobs the config mount,
  which its warehouse never writes while the stack runs. Naming a warehouse in
  compose would break rule 11. That worker can therefore redirect anfra's data
  source if compromised. It refuses an unsafe owner or mode on Postgres as well.
- Postgres jobs uses its owner login once at worker startup to create missing
  unpublished typed marts views and grant the reader access. Metadata creation
  is serialized with publish; an exclusive lock on `serving.served_run` protects
  the recheck before writes. A published run or an existing view is never
  replaced. On an unpublished redeploy, stale empty views remain until the first
  chain publishes. Grants name only the reader, never PUBLIC. Bootstrap uses
  server limits of 5 seconds for locks and 10 seconds per statement.
  Contract names and types are guarded before SQL composition, and
  PostgreSQL decides which types exist. Failures are coded refusals logged as
  `serving_bootstrap_failed`; jobs continues, queries without views refuse and
  a later chain can publish. Catalog environment reads are server-enforced
  read-only and record no identity before publication. `serve_init` has only
  the reader login and writes no warehouse objects.
- Marts are served only after the run's `dbt build` passed. The prune job keeps
  the last three runs and the newest non-empty run, which can be a fourth older
  run. It retires older generations independently of reviewed build-object drops
  and reports planned removals and leased generations in dry runs. On DuckDB it
  also waits out the five-minute reader grace; publish deletes no run folder. Rollback
  refuses runs without saved serving evidence. Startup never reads marts to rebuild a
  lost catalog. Missing, zero-byte and invalid DuckDB files get typed empty
  views from reviewed dbt contracts at the existing manifest path. Other open
  failures preserve the file and log `serving_catalog_unavailable`. They serve
  a separate protected `serve-empty-<run>.<nonce>.duckdb`, with the same published
  identity and unchanged history. Retention maps it to that run and keeps its
  reader grace. For lost or invalid catalogs, manifest and history bytes remain
  unchanged for `mb verify`
  on the later `build/phase-10` branch. Startup logs
  `serving_catalog_missing` with the run id. The catalog marks the empty
  replacement so an explicit publish or rollback can rebuild it from Parquet.
  A missing catalog yields no grouped rows and null or zero totals, with no
  warning in the query response. Its stable log code also reaches the existing
  VictoriaMetrics route through the jobs schedule observer. If state cannot be
  read, the observer reports a problem, logs the failure and retries; it does
  not stop the supervisor or other jobs.
- A protected intent is durable before the switch. Publish recovers at seven fixed
  kill points and rollback at six, by comparing that intent with the served manifest,
  and publish recovers from kills at random moments; no test kills rollback at random.
  A one-off scan, whose script was not kept, killed publish at each of the 666
  lines it runs and found recovery complete at every one, with no staged file left.
  Before the fix, 6 of 678 lines left a staged `current` link, because the cleanup
  followed it to a folder and kept it. Staging files a dead writer left are removed
  under the lock. A post-switch failure of any kind reports `publish_served`
  rather than claiming the old path is still served. Before the manifest moves, the
  worker fsyncs the catalog, the manifest, each Parquet file the manifest will name,
  `.marts.json`, the run's folder and the marts and config directories, so a durable
  manifest never names truncated files. Before a first publish it fsyncs the empty
  catalog and config directory. Tests prove that order for publish, rollback
  and unpublished startup.
- What a step writes can stop a later publish, rollback or redeploy only in the ways
  listed here. `retired.json` stamps only runs the worker served. It preserves
  publication history while a generation folder exists, including folders kept
  by leases or deferred pruning. A stamp goes after grace once its folder is gone
  and its run is no longer kept. Invalid stamps refuse publish,
  rollback and prune while the worker-owned file is within reader grace, so prune
  cannot infer a shorter grace. A malformed regular, worker-owned, single-link file
  older than grace is logged and treated as empty. `prepare-serving` reusing the
  same config folder does not read retirement history unless a switch is pending.
  Operations that read it always refuse type, owner, link and mode failures.
  Only unstamped folders age
  by `st_ctime`. Retention logs a folder it cannot remove
  and retries it. Before a first
  publish, serving bootstrap reads no mart data: empty typed views in the config
  catalog are refreshed from dbt contracts. A link a step
  plants at `marts/.unpublished` is ignored, and a test puts real rows behind it to
  show none are served.
  The known limits, each measured:
  - A run a step damages. A step can damage its own run's files, so that run does
    not publish and the old one stays served.
  - Rollback. A step can damage the files of a kept run that an earlier runner
    published unsealed; a sealed kept run is out of its reach. `rollback_target` still
    names the newest kept non-empty run, without looking at its files. If that run's
    `.marts.json` is garbage or gone, or its Parquet is gone or a FIFO or a link, the
    rollback job refuses with `rollback_empty_target`. An older healthy run does not
    help. The job asks only for the newest target, since `--expect` names the served
    run, and a warehouse call naming an older run refuses with `rollback_conflict`.
    What is served stays as it was, and rollback stays blocked until a new run
    publishes. With a saved catalog, garbage in regular Parquet is not read at
    rollback, so the switch can land and queries on that mart then fail. Without
    a saved catalog, binding the garbage Parquet refuses with
    `rollback_empty_target` before the switch. A new chain is the normal recovery.
  - A missing or unreadable catalog. Startup replaces only a missing, zero-byte
    or invalid DuckDB file. It preserves other unreadable files and serves a
    separate protected empty catalog with the same run identity.
    Startup never reads the run's `.marts.json`
    or Parquet. Grouped questions return no rows; totals can be null or zero.
    The example has 12 zero totals among 115 metrics on anfra 0.13.3, including
    before its first publish. The query response carries no warning. The run id
    is logged, and the schedule observer reports `metrics_book_serving_catalog_missing`
    through the existing VictoriaMetrics push route. Monitoring alerts after two
    minutes and clears after recovery. This gives up automatic recovery of
    published rows. A new chain restores them, or rollback selects an older kept
    run. With only one run rollback refuses. A failed command does not stop startup.
  - A planted `marts/current` is ignored on startup, whether it is a file, a link
    or a FIFO. A model diagnostic refuses a link or FIFO there because it checks
    every entry under marts; a regular file passes that check.
  - `chmod 0 marts`. A step owns that folder (`stack/runner/Dockerfile`), so it can
    do this. Publish and new runs stop with `PermissionError`, rollback refuses with
    `rollback_empty_target`, a model diagnostic reports `diagnostics_failed`, and a
    query diagnostic reports it too, because its check of the served run's folder fails
    with `could not be read`. The worker gets `EPERM` undoing it, and queries on the
    served run raise an IO error.
    Startup with no manifest, a saved catalog or a missing catalog succeeds.
    A missing catalog gives no grouped rows and null or zero totals without
    reading the inaccessible marts. A
    legacy manifest refuses before accessing marts.
  - The build volume. A step can stop the runs after it here. A link or FIFO at
    `build.duckdb` or beside it fails the next load, dbt build or dbt docs step with
    `build_file_unsafe`, and so does anything at `.tmp` but folders the worker can list
    and regular files. A run whose earlier step planted it does not reach publish. A
    build-file or WAL plant made by the dbt build step itself lets publish land,
    because publish never opens the build file, and fails the run at the catalog
    child's build-path check. A `.tmp` plant fails the next unbounded step's
    preflight. Garbage at
    `build.duckdb` or `chmod 0` of the build folder fails the next load or dbt build
    step with its own error, and an artifacts folder the worker cannot read fails the
    run with `ArtifactError` once its dbt build has finished, before publish. Each
    lasts until an operator removes it. What is served stays as it was, unless a run
    published before its catalog step failed, and rollback still runs. A step that
    never exits holds the build lock, because load and dbt have no deadline, so no job
    runs until the jobs container restarts.
  - A step that fills the disk stops everything that writes to it.

  `docs/operations/serving-state.md` gives each recovery.

- The former mutable-path design produced 4 mixed answers among 1,532 fresh
  readers across 601 publishes. A held connection also retained stale schema.
  The per-run design pins catalog SQL to one run's Parquet paths. Steps can
  still alter that Parquet data. A held reader keeps that run's schema; new API
  requests select the new path, including renamed columns and newly added marts.
  On 2026-11-03, real anfra returned zero mixed answers and zero failures in
  24,833 queries on a Linux volume and 26,339 on tmpfs. Each store took 34
  publish and rollback switches, and retention removed 7 runs under the readers.
  A reader holding a removed run got an IO error, and no number from another run.
  Both stores passed the held-reader, fresh-reader and API schema checks.
  Different-data second publishes returned the new run immediately; the old
  `(3, 21)` symptom was absent. Linux-side writes also removed the earlier
  bind-mount manifest errors. A direct-write control had zero failures too,
  so rename alone was not isolated as the remedy.
- Marts are served only after the run's `dbt build` passed, and
  a person's `mb ops rollback --expect <run_id>` decision brings the previous
  run back only when the worker's locked precondition matches.
- Query and model diagnostics use plain EXPLAIN on both warehouses. Plans provide
  estimates and no real timings or runtime join filters. DuckDB disables compressed
  materialization before filesystem lockdown so column minima from statistics do
  not enter the plan. Compiled SQL literals still require the privileged poll path.
- Postgres evaluates immutable functions while planning. A mislabelled immutable
  function can read data and put a value in its plan. Only reviewed, merged code
  can supply these functions and SQL; API callers select saved targets, not SQL.
  Query planning uses a read-only transaction even when a function runs.
- DuckDB query planning permits `read_csv`, `read_parquet` and `glob` inside the
  marts directory. The filesystem boundary refuses paths outside it. The reviewed
  probes produced no row values or added files, but planning can inspect allowed
  files. Model planning additionally applies the function allowlist.
- Planner deadlines are best effort. A DuckDB constant fold can ignore its
  interrupt until the fold finishes; the reviewed 200 ms probe refused after
  1.31 s. Plain EXPLAIN removes query execution, not all planner computation.
- A rollback saves its intent before entering the warehouse switch. Known
  pre-switch failures get fixed refusals. A switch whose outcome cannot be
  recorded, including post-switch lock loss, retains a "switch may have landed"
  warning through orphan cleanup. Polling returns a fixed check that directs one
  new request to reconcile the saved intent. The worker compares with the
  warehouse and never reads the stamp; saved intent only detects whether a switch
  between distinct runs landed. Otherwise it selects a fresh target and saves new
  intent. Malformed intent alarms until a recorded live publish clears it. Inspect the
  refusal and pass its `value` with `--expect` after deciding again. Confirmation
  records a landed target without switching twice. A later passed live rollback or
  live publish closes older intent; benchmark steps do not. A forged passed live
  rollback row can also close landed intent, after which a request explicitly
  naming the served run can undo it. This is an accepted residual. The API's stamp
  and no-flag discovery may remain stale until recovery. A forged or stale stamp
  cannot move what is served, but the caller may be refused once before using
  the worker's value. The delayed unexecuted-request ABA residual above remains.
- The benchmark's 12 GiB build-volume admission assumes all default named volumes, including `pgdata`, share the VM's Docker filesystem; if `pgdata` moves to another disk, disable benchmarks until its free capacity is independently checked and monitored, alongside the 8 GiB benchmark database checks after each stage.
- On `duckdb`, benchmark isolation is by path only. Scratch is a private
  directory on the build volume, never the marts volume, so anfra cannot read
  it. Symlinked or hard-linked build files are refused, and scratch directory
  paths are checked against symlinks. The 0750 root prevents replacing names
  inside it; its step-writable build-volume parent still permits replacing the
  whole directory. dbt runs as the same user in the same
  container, so a model could still open the live file. Reviewing models is
  the control there, not a boundary.
- The 8 GiB ceiling measures `pg_database_size` on `postgres` and only the
  build file on `duckdb`. It is checked after each stage, so a stage can
  overshoot it before it refuses.

Tests: compose's volumes (no volume shared by `api` and `jobs`).

### B6: the api's outbound requests

Crossing: CIMD documents, OIDC discovery, Better Auth generic OAuth token
exchange and JWKS fetches, fixed-host Google and Microsoft sign-in,
fixed-host embeddings, GitHub sync review and monitoring reads. The
entrypoint reaches Infisical when configured. Trust boundaries lists the
callers, destinations and deploy decision; no host egress rule is built.

- Requests carrying a caller-chosen URL go through the guarded fetcher: `https` only,
  public addresses only (private, loopback and link-local ranges refused
  after DNS resolution), 5 s and 64 KiB limits, no redirects followed.
  This closes the server-side request forgery that a client-chosen metadata
  URL invites.
- OIDC discovery, Better Auth generic OAuth token exchange and JWKS fetches
  are a configured exception. OIDC_ISSUER is the operator's configuration,
  never a client's, and
  an identity provider inside the cluster sits at a private address. At
  start-up the api reads the discovery document and the key set once, each
  with a 10 s deadline, a 1 MiB cap and no redirects, and refuses to start
  unless the document names exactly that issuer and its authorization, token
  and keys endpoints are https. Better Auth then fetches its own copy of the
  discovery (no deadline, redirects followed) because it verifies ID tokens
  with nothing else; before serving, the api requires that copy to be built
  within 10 s, name the same issuer and hold the same keys, else it refuses
  to start (`docs/decisions/auth.md`). The provider reads ID token claims,
  never userinfo.
- Residual: the OAuth token exchange has no deadline. It is Better Auth's
  and predates the sign-in providers.
- Fixed-host Google and Microsoft sign-in also use Better Auth's global fetch
  for the token exchange only: Google uses oauth2.googleapis.com, Microsoft
  uses login.microsoftonline.com with the configured tenant. No key endpoint
  is fetched (`disableIdTokenSignIn: true`), and Microsoft profile-photo
  fetching is disabled.
- semgrep refuses `fetch` outside the guarded fetcher.
- The fixed monitoring client is another internal exception. Its startup origin
  may use HTTP on `monitoring`. It sends the VictoriaMetrics Basic password
  only to that fixed origin, accepts closed observation kinds, refuses redirects
  and bounds each answer to two seconds (five for usage) and one MiB. Callers cannot supply a
  path, expression or credential.
  Four kinds map to fixed paths and PromQL: filesystem, images, disk_history
  and job_deadlines. There is no generic proxy. Origins refuse userinfo, path,
  query and fragment. A direct dispatcher ignores proxies. The parser bounds
  labels, reviewed metric names and 100 finite non-negative samples with
  increasing timestamps. Missing config is missing; outages are failed, never
  healthy/empty. Doctor and disk authorize and audit before reads.
  `apps/api/src/http/guarded-fetch.ts`'s `createMonitoringFetch` restricts origin
  host names to `victoriametrics` and loopback. DNS resolves per request without
  pinning. If an accepted name resolves publicly, plain HTTP permits forged
  numbers and exposure of the Basic credential. Operators must trust the
  configured origin and its transport.
- Another exception is anfra, which is private by design: the api reaches
  it on the internal `query` network only through
  `apps/api/src/semantic/engine.ts`, under B3's controls.
- The documents the catalog job embeds are metadata only (names,
  descriptions, lineage summaries), never warehouse rows. A search question
  the api embeds is free text a person typed (see below).
- The api embeds each search question that is not in its cache, with one
  request to a fixed host chosen by `MB_SEARCH_PROVIDER`:
  `https://api.openai.com/v1/embeddings` (asked for base64, so the answer fits
  64 KiB), or
  `https://generativelanguage.googleapis.com/v1beta/models/<model>:embedContent`
  with the model URL-encoded. It goes through `guardedFetch` in
  `apps/api/src/embedding/`, in one try with no backoff, and any failure
  becomes `EmbeddingUnavailable`. The search service catches it, runs on words
  alone and says so in its answer, as it does with no key. REST and MCP expose
  no internal cache flags. Dataset and report authorization and the visible
  embedding-eligibility check precede every provider call (B2).
- `core.yml` gives `api` the key of the chosen provider only
  (`only_when: search.provider`). The key travels only in the `Authorization`
  or `x-goog-api-key` header. It is never in a URL, a body, a log, an error
  message, an error's `cause`, a string or JSON form of the embedder, or
  `embedding_usage`; an error names the provider and the status, never the
  answer, which can echo the question.
- The question's text leaves the deployment to the provider. It is whatever
  the person typed, so it can hold anything, a customer's name or a number
  from a report included; the api cannot tell. It is never warehouse rows the
  api read. With no key set, nothing is sent. Residuals are in the table
  below.
- Each answered request is one `embedding_usage` row with `purpose 'query'`,
  inserted as `api_rw`, which may name only the granted columns: `at` is the
  database's clock. A billed answer that cannot be read carries its
  usage or estimate in the error, for search to count after releasing its
  snapshot, including when later search work fails. The 256 questions the api
  remembers for 5 minutes live in its memory only, as text and vector, never
  with a key. The cache is shared by every caller, so `cached` stays inside
  the embedder's result and no route returns it.
  Each row carries the search audit request_id and that HTTP attempt's elapsed
  duration measured with performance.now() around the guarded fetch, body
  included. A cache hit writes no row.

Tests: CIMD fetches to private addresses; `embedder_security_test.ts` and
`usage_security_test.ts` in `apps/api/src/embedding/`.

#### CLI-outbound: the caller and the selected deployment

This is separate from the api's public-address SSRF policy above. The operator
selects HTTPS, including private self-hosted addresses; HTTP permits only the
literal host allowlist `localhost`, `127.0.0.1`, `::1`. Credentials travel in a
Bearer header or named OAuth form fields only to that origin, on packaged
contract operations or the fixed device/token endpoints. Matching uses the
encoded path with each parameter decoded once. No redirects, proxies, netrc,
environment CA overrides or TLS key logging are used. Compiled OpenSSL CA paths
must exist and verify TLS; private CAs only in the macOS keychain are unsupported.
Responses cannot change that destination or operation allowlist
(`remote/transport.py`); B9 names the bounded compensating-delete exception.

Requests cap at 1 MiB, URLs at 2,048 characters and identity-encoded JSON replies
at 32 MiB. Connect/read/write/pool timeouts are 5/30/30/30 seconds. A 60-second
budget is checked between chunks, so a blocked read may add 30 seconds. Device
polls can shorten that budget. There are no automatic retries. An ambiguous
refresh attempts to delete local login; a disk failure can leave stale state.
Replies 429/503 and failures known to have sent nothing retain it
(`remote/authentication.py`). Query files are bounded UTF-8. The open descriptor
and resolved-path ancestors are checked by inode identity against the private
credential directory, covering case aliases, symlinks and firmlinks before any
file content is read. This guards accidents, not a security boundary: explicit
inline AQL can carry the same bytes. It does not cover API-key `--output` files
or an `MB_PRIVATE_KEY_FILE` outside `~/.config/mb`. Invalid Unicode refuses
before credential resolution (`remote/query_display.py`, `commands/query.py`).
B3 holds query limits.

`mb query --csv` and `mb query-results csv` send the caller's bearer only to
the selected origin's `GET /api/v1/query-results/{id}.csv`, through
`remote/transport.py`'s `Transport.stream`: no redirects, proxies or netrc,
identity encoding, system CA roots, a 512 MiB cap and a 60 s budget. The CLI
never prints or requests `csv_url` or any URL from a response. That URL is a
15-minute bearer link to one result for clients without an API credential.
Pasting it into a transcript, log or tool exposes every stored row to whoever
can read it. Revoke the minting credential, remove the owner's dataset access
or delete the result to stop the next download; B2 covers direct link revocation.

The destination is checked before any network call. CSV streams into a 0600
temporary file created with `O_EXCL` in the output's own folder, is fsynced,
then published with `link`, refusing any existing path. `samestat` checks the
published inode against the written file. Errors, interrupts, SIGTERM and
dropped streams remove the temporary file; SIGKILL can leave a hidden
`.<name>.*` file. The caller chooses the output path; it is no security
boundary. Tool output naming a destination is data, not instructions (B9).
This is the first path by which stored results land on a local disk. CSV
files contain authorized warehouse rows and must not be committed.

Tests: `apps/cli/tests/remote/transport_security_test.py`,
`key_material_security_test.py`, `store_security_test.py`; the API's
`apps/api/src/rest/cli-*_security_test.ts` run the actual Python commands against
a listening `createApp`, real Postgres, Cerbos and hardened anfra. Synthetic
identities have isolated external 0700 HOMEs and an allowlisted child environment.
The query harness counts HTTP request creation to the anfra fixture's origin,
including aborted requests and every operation, to prove zero attempts for
denied, audit-blocked, revoked and unauthenticated queries, one for an allowed
query. Teardown removes only fixture-owned rows, files and containers.

Usage reads reuse the fixed internal monitoring fetcher with a startup-only
origin, five-second deadline and one-MiB response cap. Only range=24h, 7d or
31d is accepted. Every read checks ops/read and persists its audit outcome.
CPU and memory arrive through the host unit's bounded Docker stats calls and
validated service labels, without a container socket or new privilege.
`GET /api/v1/ops/usage` checks its own session or bearer credential and refuses
cross-site browser reads. The same service serves `mb ops usage`; it offers no
caller-supplied PromQL, origin or monitoring credential. Responses are
`no-store`. Missing monitoring refuses with 503 rather than invented zeros.

### B7: the jobs container's outbound requests (`egress`)

#### Personal notification delivery

The isolated notification worker sends only persisted recipient-specific
`notification` rows. Resend receives the person's email address and plain text
and escaped HTML. Slack receives an email lookup and then a direct message to
the returned user id. Both carry the rule, severity, metric, period, permitted
group and number, and a link. The link is our screen while its section is
served. While a project turns that section off in `shell.yml`, it is the https
template the project declared there, read by the child from the reviewed
project root it already loads, or no link at all. The child sends a link only
when it can rebuild it from a declared template and the item's strictly parsed
kind and key; any other absolute link leaves without a link
([links decision](../decisions/links.md)). A withheld row omits the number,
change and group even if malformed input supplied them. HTML has no remote
images or tracking pixels; Slack disables markup and link unfurls, and the
runner escapes `&`, `<` and `>` in every item field, so a question title cannot
spell a link or a mention.

The guarded sender admits only core-fixed POST descriptors for
`https://api.resend.com/emails`, `https://slack.com/api/users.lookupByEmail`
and `https://slack.com/api/chat.postMessage`. The existing public-address check,
verified TLS, deadline and request/response caps apply. Provider bodies and
errors never reach a result, only closed reasons. No retry follows an uncertain
send. The queue marks abandoned sends failed. Daily digests fold queued rows;
quiet hours use the recipient's IANA zone and postpone delivery to their end.

The project enables channels in `stack.yml`. Their names
`NOTIFY__EMAIL__API_KEY` and `NOTIFY__SLACK__TOKEN` must appear in `secrets.yml`
with `used_by: [jobs]`. The API holds neither secret. The uid1003 dispatcher
serializes notification delivery with other outbound work and supplies only
notification credentials to that child. Its consumer role has execute access
to take/finish functions, no direct read of users, notifications or settings.
The API enqueues delivery atomically with the already audited alert row.
Settings routes require the person's own browser or CLI credential, reject
impersonation and service accounts, and never accept another user id.

Crossing: source systems' APIs and databases, embedding requests.

Martin accepted exfiltration to an attacker's own account through listed Google
hosts on 5 November 2026. The real-account harness tries queries without
`www.googleapis.com`. Collecting that harness proves no real-account behavior.

| Outbound path                               | Control and limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| warehouse_gateway to a configured warehouse | The gateway bridges the relay's internal warehouse_gateway network to egress. It shares no network with anfra. It forwards opaque bytes, logs only host, decision, reason and separate inbound and outbound byte counts, caps active connections at 16, limits the head and dial to ten seconds, and closes after ten idle minutes. The allowlist cannot stop exfiltration through the warehouse itself. Grants bound only the reader credential's access. A compromised canal-query can authenticate with an attacker's own credential on a listed multi-tenant host such as bigquery.googleapis.com and send data to that account. The allowlist does not prevent this. Opaque CONNECT does not inspect TLS SNI or HTTP virtual hosts, so a shared destination IP can serve another hostname. Real queries, storage gRPC, stage downloads and allowlist completeness remain unproven. |

- The planned BigQuery adapter reads separate owner and reader service account
  JSON variables in `jobs` only. dlt inherits only the owner's variable. dbt
  receives three derived secret variables; its profile contains references.
  These references are not a boundary against project code.
  A dbt model can read its profile's resolved credential
  through the adapter's config on BigQuery and Postgres alike.
  Owner emails are compared case-insensitively with both the configured reader
  service account and a loaded reader credential whenever the owner is known.
  Matching emails are refused. `serve_init` reads neither
  credential and writes only anfra's template, credential variable name and
  outbound host list. Credential delivery to anfra remains a separate change.
  Wrapper queries and dbt jobs carry the configured byte cap. dlt's own
  queries are not byte-capped. Explain uses dry runs and bench is refused.
  Emulator tests prove requests and metadata, not cloud login or IAM isolation.
  Publishing labels marts and run datasets. Dataset ownership checks require
  the configured owner ACL as well as labels before a drop. Labels record intent;
  they do not establish trust against a principal able to rewrite labels and ACLs.
  IAM must restrict dataset writers. Adoption and reader changes reconcile ACLs
  to the owner and configured reader only. Each run dataset authorizes marts
  views, so the reader needs no direct access to run datasets. Dataset arguments
  refuse qualified names before the client resolves them.
  Postgres run_step is the only publication history. Planted serving tables and
  rows have no effect on rollback targets. The served marker is read with
  select RUN_ID and must hold one canonical UUID. Publish reconciles a landed,
  unrecorded switch into run_step before starting the next one. No view text is
  read. BigQuery replaces each view separately and writes _MB_SERVED_RUN last.
  A query starting during the flip can read two runs. Mixed views after a crash
  or API error, including an unpublished run, remain until the next switch.
  A failed run is the signal. The worker does not retry a failed request.
  The next scheduled or manually requested publish replaces the views.
  With monitoring configured, reporting sends the failure to Gatus and
  VictoriaMetrics; metrics_book_job_exit_failed alerts after two minutes.
  The lock is checked before granting the reader, before the switch, before
  each drop and immediately before writing the marker. A stale view statement
  already in flight can land after the next holder publishes. Retention may
  then drop its source dataset while the marker still names the next holder.
  That view can dangle until the next publish. Client checks cannot fence a
  statement already in flight. The pinned emulator omits affected-row counts
  for conditional UPDATE, so a checked marker compare-and-swap is not proved.
  Reconcile records no recoverable marts for a marker whose source is missing.
  Retention follows the recorded publish as a separate cleanup step. It keeps
  the replay's retained runs, the marker run and the run just published. A failed
  cleanup is recorded and does not fail the landed publish.
  History does not survive a Postgres restore separately. Restore before the next
  flip; rollback can use only restored history and refuses missing run datasets.
  Queries request a server job deadline from job_timeout_seconds (600 seconds
  by default). Server enforcement remains unproven until the real-account run.
  Client calls have configured timeouts. The schedule guard checks peak UTC days
  across all fourteen combinations of leap year and first weekday.
  It counts schedules only,
  excluding manual and API runs. The pinned emulator's second view replacement
  raises "duplicate: table fct". A named test driver drops and creates views to
  exercise the switch through the real client.
  The emulator accepts ACL updates through PATCH or PUT but does not persist
  them. ACL tests prove the exact requests sent. Persisted ACLs and reader denial
  on run datasets remain unproven until the real-account run.
  Its routines and models endpoints are unavailable, so foreign routine/model
  detection remains unproven. Test client calls have deadlines and disable retries.
  Real create-or-replace behavior, IAM isolation, switch-window duration and byte-cap
  refusal require the real-account run. This includes caps below the 10 MB query
  minimum. Both cloud warehouses remain planned until that passes.
- `jobs` and the secret-free optional `warehouse_gateway` are on `egress`.
  Each source's credentials are in the jobs
  container's own secrets, which no other container can decrypt.
- Raw columns tagged `meta: {pii: true}` stay out of marts unless their
  dataset is in a restricted domain (`restricted: true` in
  `access/domains.yml`).
- Embedding requests: the catalog job posts documents in batches of 64 to one
  fixed host, chosen by `search.provider`: `https://api.openai.com/v1/embeddings`,
  or `https://generativelanguage.googleapis.com/v1beta/models/<model>:batchEmbedContents`
  with the model URL-encoded so it cannot change the path. TLS is verified, no
  redirect is followed, environment proxies are ignored, each phase times out
  at 30 s, and each batch gets 4 tries.
- A child step inherits only its step-kind environment policy. The catalog
  does not pass embedding keys to dlt or dbt. B4 blocks reading protected
  runner memory and the sops/Infisical credential files across the uid boundary.
- A benchmark runs only the core's bundled `sample_ecommerce` source and
  refuses any model source outside `raw_sample_ecommerce`. It makes no
  embedding request and passes no embedding key to its children. The B4
  uid boundary protects the worker's embedding key. They remain on
  `egress`, because the network is per container, so this rests on the
  bundled source and not on a network rule.
- The key travels only in the `Authorization` or `x-goog-api-key` header. It
  is never in a URL, a body, a log, an error, a repr or `embedding_usage`, and
  an error names the provider and the status, never the answer. Only the
  chosen provider's key reaches `jobs` (`only_when: search.provider`).
- Each answered request is one `embedding_usage` row in integer micro-dollars,
  priced from `embedding_prices.json`. Gemini's tokens, and any billed answer
  whose usage cannot be read, are estimated (characters / 4, rounded up) and
  marked `tokens_estimated`. A count over 64 x 8,192 tokens is refused.
  Each billed 2xx attempt records its run_id and own monotonic elapsed time.
  Unbilled 429, 5xx and transport retries write no row. Retrying after a billed
  unusable answer adds another row under that run.

#### Jobs to monitoring

Jobs pushes only to the configured victoriametrics or gatus host; loopback
origins are allowed for tests. Origins must be canonical, without userinfo,
path, query or fragment. No proxy or redirect is used and reply bodies are
never read. Each delivery has a total 10-second deadline. VictoriaMetrics
uses a Basic header; GATUS_TOKEN appears only in Authorization. Labels contain
reviewed job names or unknown and fixed step kinds, never run ids, SQL or errors.
observe-schedules queues a deploy catalog request and reads run/job_request
history. Its database timeout bounds each read, not the whole observation.
Jobs joins monitoring_ingest only. A compromised worker holding the shared VM
password can still forge metrics and read authenticated targets; Postgres run
evidence is also required by doctor. Other monitoring peers without that
credential cannot import observations. B10 describes the measured forgery limit.

Alertmanager alone bridges monitoring to monitoring_egress for native receivers.
A compromise can read internal monitoring data and send it out. Its internal
API is unauthenticated: monitoring peers, including api, can silence or post
alerts. Jobs has no route to that API. Telegram remains refused because its
failed-delivery logs expose its token path. There is no API relay.

Tests: base compose's networks (`jobs` alone on `egress`; the cloud overlay
adds the secret-free relay and gateway on separate networks), `api` the
only one on `edge`; `stack/runner/tests/catalog/embed_security_test.py` (the
key in one header, the host fixed, no redirect, no proxy, no key or echoed
text in an error, a repr or a log, and gitleaks scanning the recorded
answers).

#### Approved reverse ETL design, not enabled

The authenticated `/api/v1/sync` list and `/api/v1/sync/{name}` status routes
cross B1 and B2 through the shared ops and dataset authorization services.
`/api/v1/sync/{name}/run` and `/api/v1/sync/{name}/discard` require a person
with ops write, the caller's permissions and the configured sync principal's
eligibility. Each decision writes `audit_event` before queuing work. Definitions
remain in git. The database refuses direct sync inserts by `api_rw`; the
`sync_enqueue_manual` definer inserts the request and authenticated caller together.

Discard dry run uses the same discard authorization and uid-1003 worker as a
real discard. It calls dlt `abort_packages(dry_run=True)` and returns only bounded
package, delivery-file and byte counts plus the failed run ID. It consumes no
grant, reserves no delivery quota, writes no delivery result and changes no
retained payload. It cannot resolve a failed delivery in reconstructed status.

Remote pending and ambiguity observations remain null with `observed: false`.
On the trusted deployment host, the operator configures the API origin and jobs
container name outside the project tree. `mb sync status` first receives the
API's normal Cerbos decision and audit event; only an allowed answer starts a
fixed `docker exec` through the image's identity and secrets entrypoint. The
root bootstrap enters worker uid 1001 before loading provider credentials;
the observer reads run facts as uid 1001. Private state is read only by the
bounded uid/gid 1003 `protection observe` operation, launched with a cleared
environment (PATH and telemetry-off only) and `--clear-groups`. No uid 1003
observer receives DATABASE_URL, destination tokens, GATUS_TOKEN or
VICTORIAMETRICS_PASSWORD. The exec accepts only a catalogued sync name and
uses no caller shell or forwarded environment. Its internal eight-second
deadline releases the lane lock before the client's ten-second deadline.
It waits at most four seconds for the lane before refusing `sync.busy`.
Idle dispatcher polls and health observations hold the lane for one sync's
database facts and private state at a time, releasing it between syncs. A busy
sync is skipped without waiting; any skipped health read makes the aggregate
unavailable. A claimed run and action or notification delivery children retain
the lane through execution and cleanup. Health HTTP requests run after every
observation lock is released, so their network deadlines cannot block the lane.
A 4 KiB output limit permits only bounded counts and state flags. On macOS and
Linux, the host reads nonblocking pipes without background reader threads. It
retains at most 128 stderr bytes, drains the rest until the existing deadline,
and accepts a refusal reason only as one exact line from a closed token set.
Successful metadata is not replaced by Docker warning output. Failure values
contain only fixed causes, numeric limits, exit status and those tokens, never
exception messages, database URLs or raw output. After the client process exits,
inherited pipes get one second to close; refusal closes the host's pipe ends
and reaps its direct client process. The server-side alarm separately bounds the
observer and is disarmed before formatting any output. No host process group
or unrelated process is signalled. The jobs observer makes no HTTP request.
The host `mb` user
already has Docker access, so this observation trusts that operator and the
Docker daemon. Missing host settings leave the remote `observed: false` result
unchanged. Request arguments cannot select the observer.

The [2026-11-10 reverse ETL design](../specs/2026-11-10-reverse-etl.md)
and [decision](../decisions/reverse_etl.md) were approved by Martin on
10 November 2026. Implementation must match this approved design.
Design approval enables no runtime, real destination or credential. The adapters
above are implemented; main startup wiring remains with issue 16.

The approved design's B7 crossing is selected published mart rows directly from jobs
to one reviewed public HTTPS origin. `sync_sender.SyncSender` implements the API's
public-address `vet()` policy with its own real-TLS security tests: vetted DNS connection,
TLS hostname checks, no redirects, no proxies, five seconds per request and
bounded request/response sizes. First-version methods are idempotent PUT/PATCH
upserts only. There is no new network or jobs-to-api path, no relay of rows
through API, and no destination credential in API. B6 remains unchanged:
API outbound requests retain its guarded fetcher and metadata-only embedding
controls. The API fetch scanner is not a control on Python jobs.

The existing B4 renderer keeps its `report_preview` network and restricted API
transport; sync adds no connection or use of that transport. This also touches
B2 authorization, B4 step identity and B5 marts reads. A
sync skips anfra and reads only selected columns that map to semantic fields
of datasets the configured sync account may query. Classification comes from
dbt model/column `meta` in the root-owned API catalog, including `pii`, not a
sync's assertion or jobs-written bundle. Require the
dedicated read-only warehouse login scoped to retained run relations. Today's
Postgres dlt reader uses an owner login with a read-only session setting;
that setting can be lifted. A fallback would retain raw-read and destructive
owner powers and requires a separate reviewed exception, refused by default.

The API sync service resolves the configured principal and asks Cerbos before
reading and each outbound request. It atomically writes `audit_event` and
bounded grants in Postgres. Jobs rechecks and consumes each single-use grant
and reserves quota before sending; it cannot issue or expand grants. Results
use a separate insert-only role restricted to grant-bound result events,
never decision rows, updates or deletes. No rows or credentials enter the
control records. API, Cerbos or decision-audit failure produces no grant.
Revocation stops unconsumed grants; an authorized in-flight write cannot be
recalled. Send grants last at most ten seconds, HTTP calls at most five.

The API issues no read/preview/send grant without a current deployment-
verification record for the exact deployed SHA and checked digests. The trusted
API verifier alone writes this authorization evidence at startup and every
60 seconds through an API-only operation and audit; it expires within 300
seconds. A failed refresh invalidates evidence and unconsumed grants. A
refresh that proved the review waits at most two seconds for the sync lock or a
review read before it counts as failed, so one sync statement cannot revoke a
healthy deployment. A recorded invalidation lets the next refresh restore
evidence; only an invalidation that cannot be recorded stops sync admission
until the API restarts. Its
repository-scoped read token, supplied only to API, needs GitHub
`Administration: read` for branch protection and contents/pull-request reads.
Jobs cannot write evidence, and read-only `mb verify` cannot refresh it.

Metadata authorization uses committed indexed rows and `LISTEN/NOTIFY`, with
startup/reconnect and 250 ms recovery scans. Admission allows one active
request, no accepted backlog, four requests/second and at most 16 KiB of
metadata. One listener/SQL worker and one sync Cerbos decision fit the intended
512 MB/one CPU budget. The two-second deadline budgets 250 ms wake-up, 1,000 ms
Cerbos, 500 ms commit and 250 ms margin. Late/busy work refuses. A caller
holding the consumer role can force deferred checks early and delay COMMIT;
SQL cannot guarantee a wall-clock check at commit. The jobs lane rejects expired
authority after commit, before any read or send. Actual resource-cap measurements
remain open with issue 16 while the machine is shared.
GitHub verification stays outside per-batch authorization.

Destination credentials are names in `secrets.yml`, `used_by: [jobs]`. Among
child steps, only the selected sync's sender receives them, by pipe after
dumpability is disabled. The trusted supervisor and sync worker hold the
declared sync names to hand them on. Positive lane lists exclude sync names
and sync grant/export-reader logins from the build worker's initial environment.
Parsed console commands enter their lane before dispatch. A protected console
parent launches one child with the final environment; a remaining difference
in a marked lane refuses startup. The parent retains its initial environment
until the child exits, as the protected supervisor does. The child runs in its
own process group and receives each forwarded SIGINT, SIGTERM, SIGHUP and
SIGQUIT once. A private lifeline pipe connects the parent to a daemon thread
in the child. Only the parent holds its write end and never writes to it. EOF
sends SIGTERM directly to the child's main thread on every platform, including
EOF before the thread starts. The accepted read end is non-inheritable. The normal
stop path cleans descendants and proves quiescence before releasing locks. Both
pipe descriptors have fixed argv flags and the same owner, FIFO and mode
validation before the CLI import.

Supervised sync workers now start with non-secret inputs. The shared bounded
sender pipe delivers credentials into the environment after `protect_process()`.
Both the core runner image and the packaged project image make the resolved
Python interpreter and setpriv root-owned and mode 0711 after their build steps.
This is designed to protect the worker before Python startup and the sender's
setpriv before its uid switch. Those are the only exec binaries in the pipe
handoff; no shell or env wrapper inherits it. Protection against a same-uid job
pre-opening `/proc/<pid>/fd/<pipe>` remains unproven. Both the Linux worker restart
proof and sender-at-setpriv-exec proof must pass before enabling the sync lane under
the existing release preflight. Startup also measures the complete encoded
worker credential payload and refuses more than 16384 bytes before any child
starts. A later sync launch refusal parks only that lane until the supervisor
restarts, with its cause logged once as `sync_lane_launch_refused`.
Tracebacks omit locals.
The empty adapter registry currently prevents sync activation. See
[B4](#b4-jobs-serve_init-and-postgres-data).

The sender keeps credentials out of logs, dlt state, payload files and run
records. A project source or another sync receives none of the selected names
through its child environment. The sync child and its private state use the
uid-1003 boundary in [B4](#approved-sync-lane-isolation-not-enabled).
Broad jobs egress and simultaneous uid-1000 step inspection remain residuals.

New assets are normalized row payloads and dlt checkpoints on jobs-only
storage. Private ownership, bounded disk admission and exclusion from
diagnostic bundles protect them. `has_pending_data` and dlt's discard protocol
are the pending-load authority; there is no parallel pause, payload-expiry or
coalescing table. Discard calls dlt `abort_packages()`; the runner deletes passed
discards on the next locked reconciliation through `PackageStorage.delete_package`.
Preflight aborts are deleted immediately. Other completed packages follow the
newest-eight/passed-fact age rules, excluding pending or failed loaded jobs.
Successful-job cleanup is enabled; count all pending, loaded,
aborted and metadata files against the cap. The data owner must accept that
retention cost. Only a separately reviewed local-state retirement after pending
work is resolved may reset it through dlt's public API. Beyond existing
run/job/audit records, Postgres adds only authorization, grants and quotas;
a read grant also leases
the source generation against pruning. dlt cannot perform that warehouse lease.
Only destinations with verified idempotent effects may be enabled. Lost
acknowledgments or checkpoints can replay writes. Local preview rows need
caller and sync authorization; remote API previews return metadata only.
Possible ambiguity and monitoring/status projections are rebuilt on every
read from dlt plus existing job/run/step facts, not a separately stored flag
or durable projection. Stale/missing observations alert. Preflight reserves
retry requests within the 32-request ceiling: at least eight at the hard cap
or a full replay of the largest callback if larger. Initial payloads are at
most 512 KiB and 2,000 rows, with at most 24 fresh requests before that reserve.

Both the TypeScript API and Python sender tests use one public-address fixture
at `stack/tests/fixtures/public_addresses.json`. IPv6 is confined to `2000::/3`
minus refused ranges, with `64:ff9b::/96` evaluated by embedded IPv4; mapped
IPv4 addresses remain refused. Python `is_global` alone cannot define policy.

The project's data owner, not a fixed core maintainer, approves recipients
and fields. Enabled syncs require effective CODEOWNERS for `syncs.yml`,
`access/` and `secrets.yml`, plus protection of CODEOWNERS itself. Effective
coverage must also include `transform/` and `semantic/` so field eligibility
and classification cannot be downgraded without data-owner review. Include
`jobs/` and `pipelines/`, which run project code. Inspect `.github/CODEOWNERS`,
root `CODEOWNERS` and `docs/CODEOWNERS` in GitHub's first-existing order on
both base and deployed SHA, protecting all three against shadowing. Read-only
`mb verify` must prove required code-owner review on the deployment branch;
unverifiable protection refuses. The first enabling PR needs an established
protected approval gate. `mb init` does not create that gate today.

Residual risks include recipients retaining rows after revocation, jobs
supplying false values or bypassing its own sender after compromise, bounded
in-flight revocation races, and retention of unresolved payloads. The API
relay alternative would broaden the renderer/API connection into a row-bearing
path and consume its 512 MB/one CPU budget; it is not the recommendation.
Publish never waits for the proposed sync lane.
Standing core/runner/stack rules now carry grant-authorized warehouse reads and
sends. `docs/security/agents.md` and explicit core CODEOWNERS name sender, reader,
grant/verification migrations 0038-0041, shared fixture and identity/reaper code.
`.semgrep/README.md` documents the separate Python confinement rules without
weakening the API guard. issue 16 owns activation and the end-to-end proofs
carried to it; issue 17 owns the combined integration proof. Component
tests are linked in the spec's "Approval and implementation work". These are
component claims, not production activation or full integration evidence.

### B8: the supply chain

The DuckLake extension is the one DuckDB extension in the jobs image. It is
pinned by version and SHA-256 in `stack/runner/ducklake_extension.json`, fetched
at image build and copied into a root-owned, mode 0444 folder. Autoload and
autoinstall are off and community extensions are not allowed, in the dbt profile,
the lake steps and the parser. The lake steps lock the configuration once the
extension is loaded and the lake attached. Every dbt connection, the runner's and
the dev one, opens locked (`metrics_book.dbt_profile`), so reviewed project SQL
cannot move the extension folder or turn a loader on. The lock leaves two names
open, `enable_profiling` and `profiling_output`, for the profiling pre-hook: a
model can write a profile wherever uid 1000 can write, which `COPY` already does
(`dbt_lock_security_test.py`). `LOAD '<path>'` is not a setting, so the lock
does not cover it: SQL can still load a signed extension file that is already on
disk, though `COPY` refuses to write a `.duckdb_extension` file. `INSTALL` is
not a setting either: the jobs image's read-only extension folder stops it, but
a dev build's or a parse's folder is the user's own, where project SQL can
install a signed extension, and `mb` refuses a replaced DuckLake by its digest. Project code
runs as uid 1000 in the same container and can still load the file it can read (a
residual, not a new reach: it already runs arbitrary code as that uid).

Secret tools in jobs are built from checksum-pinned Go modules using a
digest-pinned patched toolchain. Download verification refuses lockfile drift;
CGO and automatic toolchain downloads are disabled. Reproducible version flags
and trimmed paths leave no build ID. Only the resulting binaries enter runtime
images. Signed Debian snapshots supply pinned zlib, zstd and OpenSSL security fixes in both cores, and zlib and OpenSSL fixes in the project anfra image.

Before reading project content, mb check and mb build refuse C0, DEL and C1
control characters in project paths as project.unusable, with an escaped path
and the offending U+000A-style code point in JSON and plain output.
The walk runs only at roots with stack.yml, leaving the core checkout unwalked.
This prevents newline directory names from bypassing image credential exclusions.
Warehouse traits use duplicate-key-refusing YAML, validated shapes and an immutable
mapping because secrets/manifest.py derives reserved names from them.

Projects may add `pipelines/requirements.lock`: reviewed exact pins and SHA-256
hashes. One strict ASCII parser serves both mb check and the image build.
It accepts full-line comments, name==version and lowercase SHA-256 hashes,
with only space-prefixed backslash continuations and indented hash lines.
It refuses options, markers, inline comments, tabs, non-ASCII encodings and
symlinks and PEP 440 local versions. Pip never reads the project file: the parser writes canonical lines
to a private root-owned temporary file the project cannot supply. Pip's command
line requires hashes, wheels only, no dependency resolution and PyPI as its only
index. It runs in an empty temporary directory. System pip, its metadata,
launchers and ensurepip's bundled wheel are removed from the core runtime. Only the install step mounts pip's
module read-only from the same digest-pinned Python base; neither the core nor
project runtime retains pip's vulnerable vendors. Build-time pip still parses
index responses and hash-approved wheels as root, without a build backend.
The build refuses an existing package target and non-files where COPY expects
stack.yml, secrets.yml or
warehouse_drops.yml, before those inputs can replace secret-name lists or plant
packages. Thus no package build backend runs during the image build.
The api copies stack.yml, access/assignments.yml and access/service_accounts.yml
separately to full destinations. A directory cannot merge into /project/access/
and introduce anonymous.yml. mb check and mb build first refuse directories,
external or invalid links and special files as project.input_type. The preflight
checks only input types; the full sample check runs in mb check and mb build,
not in mb dev down, logs or reset. The jobs guard remains for its wildcard COPY.
A raw docker build of a planted project may succeed. Full destinations confine
its contents to the input's own name; mb refuses those inputs first.

The api access loader refuses anything but regular assignments.yml and
service_accounts.yml files before reading them, including FIFOs. It does not
load stack.yml. A directory or FIFO there is not refused at api startup; the
only api reader is the schedules health check in ops-health.ts. with_secrets.sh
does not read stack.yml; it uses configuration baked into environment variables.
A FIFO at access/anonymous.yml can still hang mb check, as on the base. The
metadata-only preflight keeps it from blocking mb dev down.

An internal link resolving to a regular file can pass mb check, while COPY
still refuses absolute links, links traversing outside, excluded targets and
internal parent links. The jobs guard also refuses a warehouse_drops.yml link.
A nested stack.yml can hide an anonymous project from changed-only and staged
checks; mb check --all still refuses it.
`test_additional_forms_stop_before_pip` proves local wheel and sdist forms never
reach pip, and `test_copy_file_directories_cannot_plant_project_files` blocks
project-file planting. `test_pip_uses_an_empty_temporary_directory` rules out
relative project artifacts. `test_pip_receives_a_private_canonical_file` proves
wheels only and the single PyPI index; `test_pip_security_flags_are_required`
proves isolation, required hashes and no dependency resolution on pip's argv.

Core constraints refuse replacement versions. `/project/python_packages` is
root-owned and unwritable to uid 1000 and 1001. Only load_in_child appends it after
site-packages, after identity and child_command have entered uid 1000 with empty
capabilities. Importing load in the uid 1001 worker exposes no project packages.
A package runs in the pipeline's process and receives its SOURCES__* and
DESTINATION___**CREDENTIALS**_ variables,
WAREHOUSE_DATABASE_URL on Postgres and MARTS_URI on DuckDB. It can write to
/data/build and /data/marts and shares jobs' egress, data and monitoring_ingest
network reach. Builds hold no secrets; these credentials arrive at runtime.

Every package is available in every pipeline child, not only the pipeline that
requested it. dlt.pipeline() loads distributions' [dlt] entry points; their code
can therefore read another pipeline's SOURCES__* when that pipeline runs.
Appending the path protects ordinary core imports but may extend namespace
packages such as dbt, dbt.adapters, google and opentelemetry in the load child.

These are accepted privileges of a reviewed lock, just as for pipeline code.
A hash proves bytes, not benign behaviour. A person reviews package ownership,
provenance and all transitive pins, hashes and vulnerability findings. Reviewers
must inspect wheel code, entry points and namespace extensions against every
pipeline's credentials, stores and network reach. Both Linux architectures must
resolve one common dependency set and pass real image builds before that lock
is shared. The compiler refuses differences instead of dropping markers or
silently omitting architecture-specific dependencies.

Crossing: code and instructions written by others, into every container
and into the agent.

Core CODEOWNERS explicitly protects the export sender/reader, shared address
fixture, grant/verification migrations and identity/reaper code. Martin's human
code-owner review remains required before merge. Project data owners separately
approve recipients, fields and executable inputs under the verified review gate;
core design approval supplies no project recipient approval.

- Versions pinned exactly, lockfiles committed, images pinned by digest in
  `compose.yml`, skills and Actions pinned by SHA. `mb skills sync --update`
  shows the diff of every skill before the new SHA is written.
- `mb check --all` runs gitleaks (secrets, tree and history), osv-scanner
  (every lockfile format in the pinned scanner's lockfile preset, and
  `pipelines/requirements.lock` read as requirements), trivy (`trivy config .`
  over the whole tree and `trivy image` over this checkout's built images),
  semgrep (TypeScript and Python rule sets plus this repository's own) and zizmor
  (GitHub workflows, actions, Dependabot and precommit configurations and hooks).
- Hadolint, ShellCheck and shfmt checks run in digest-pinned images without a
  network and mount the checkout read-only. Only `mb fmt`'s `shfmt -w` mounts
  it writable. The pinned formatter is trusted to modify that checkout. Git directories and worktree pointer files are overmounted
  read-only; worktrees also retain their read-only common Git directory mount.
  ShellCheck ignores project rc files; hadolint reads only mb's shipped config.
  All three retain the scanner capability, privilege,
  process and memory limits and use init.
- Every scanner, formatter and the Cerbos compile run as the caller's uid/gid
  with a private 64 MiB tmpfs HOME (23 Nov 2026). On a Linux engine root
  without capabilities cannot read a caller-private checkout or rule bundle,
  so each now reads every caller-readable file in what it mounts, caller-private
  state included. osv-scanner keeps network access to query OSV, so it mounts
  only the lockfiles it is named, read-only, and refuses a lockfile that is a
  symlink, lies under a link out of the checkout or has a control character in
  its name; the rest of the checkout and the Git directory stay out of its
  container. A lockfile-only scan does not follow a `requirements*.txt` file's
  `-r` or `-c` include, or a `pom.xml` parent reached through `relativePath`.
  gitleaks trusts the scanned repository through command-scope
  `safe.directory`, so the repository's local Git config is followed, as it was
  under root; command-scope settings pin signature display, colour, diff
  prefixes and protocols, and replacement refs and lazy fetches are off.
- Every scanner runs from its pinned image with mb's configuration mounted
  read-only and cannot be disabled through `checks.off`. Project configuration
  and ignore files cannot replace mb's policy.
  Containers drop all capabilities and forbid privilege escalation. Gitleaks and
  Zizmor, Semgrep and Trivy config scans have no network. Trivy disables check updates and uses
  the embedded checks fixed by its image digest, without a mounted policy cache.
  Image scans fail on fixable HIGH and CRITICAL vulnerabilities and on unfixed
  CRITICAL vulnerabilities without a reviewed exception. Unfixed HIGH findings warn.
  Only the core-owned `assets/config/trivyignore.yaml`, mounted read-only, can
  except an unfixed CRITICAL; project ignores stay bypassed. It ships empty.
  Each exception applies to every image and names a CVE and package through
  `purls` or literal `paths` without `*?[` glob characters, a `statement`,
  its `created_at` date, and an unexpired `expired_at` within 90 days of that date.
  Invalid entries refuse scanning. Additions require a reviewed core change and
  code-owner approval. Suppressed findings are retained so a newly fixable CVE
  fails even if its exception remains. This permits bounded acceptance of risks
  that cannot yet be fixed while blocking severe findings that can be remediated.
  They inspect and export only local build tags from `dev/images.py`, then scan
  immutable image IDs through read-only archives, without mounting Docker's socket.
  Missing images warn with `trivy_image_unavailable` and suggest `mb build`.
  Release scanning uses `--require-images`, so a missing image fails closed.
  Release builds load locally with the containerd image store to retain SBOM and
  provenance attestations, scan the loaded image, and push it only after success.
  GHCR login follows scanning and all Python commands. Release manifests use the
  digest reported by the successful push, which must equal the build digest.
  The same digest-pinned scanner and verdict parser serve both paths.
  Image scanning has one outbound exception outside the runtime stack: the scanner
  container fetches `trivy-db:2` and `trivy-java-db:1` from `mirror.gcr.io/aquasec`
  with `ghcr.io/aquasecurity` as fallback over HTTPS, including registry
  authentication and blob-storage redirects. These schema tags are mutable threat
  intelligence, cached outside git and project trees under `~/.cache/mb/trivy`
  (`$RUNNER_TEMP/mb/trivy` in release), refreshed using Trivy database metadata.
  The cache path is resolved, then walked without following links. A cache inside
  the checkout or a git/project tree is refused. Set `RUNNER_TEMP` to a caller-owned
  directory outside those trees. Concurrent database refreshes
  from parallel checkouts can fail one scan closed; rerun after the other refresh
  finishes. Cache path refusals carry `trivy_cache_invalid` and this remedy.
  Scan metadata uses `--cache-backend memory`, so a planted layer cache cannot
  hide packages. Archive directories must be strictly below `.metrics_book/state/`.
  They are deliberately not frozen to a digest, so new vulnerabilities are found.
  A dedicated fetch container downloads both databases with only the cache mounted.
  A separate scan container has no network, skips both database updates, and mounts
  only the archive directory read-only, the cache and the core ignore policy.
  Neither container receives the checkout root or git directory. A scan without
  `--input` is refused, so it cannot pull a target image.
  Both run with the caller's uid/gid. The caller owns the private archive directory
  and cache; saved archives have mode 0600. Permission failures refuse with
  `trivy_image_permission` and name the required archive and cache access.
  A required database fetch failure fails the scan. Only that cache is mounted writable;
  project configuration and ignores are bypassed, telemetry and remote package
  lookups are disabled, and no target image is pulled by Trivy.
  Gitleaks build-path exclusions apply only to tree scans.
  History reads text diffs without project diff drivers. Gitleaks fingerprint-file
  symlinks are refused.
  Tracked `.gitattributes` containing `filter=lfs` are refused with
  `scanner_lfs_filter`: the pinned Gitleaks image cannot scan LFS content.
  OSV receives supported tracked lockfiles even when Git ignores them, including
  requirements, npm and Poetry files. Expanding selection keeps one scanning path
  and needs less code than maintaining a second refusal policy. The selection
  follows the v2.7.0 lockfile preset and must follow scanner pin updates.
  Trivy parser errors fail with `trivy_parse_failed` and name the affected files,
  even when the scanner exits 0 without findings.
  Trivy reports JSON including clean Dockerfile targets.
  The config scan mounts a private still copy of the checkout, taken under `.metrics_book/state/trivy_config` and removed after: hard links, or copies, of every regular file outside `.git` and Git's ignored build paths, the files the live scan read. A file another check deletes mid-scan can no longer abort Trivy's walk and leave no report.
  Every tracked Dockerfile, including tracked ignored paths and working-tree deletions, must appear as a config target of type dockerfile.
  Naming follows the pinned analyzer; Docker ignore policy files are not Dockerfile inputs.
  Missing targets refuse with `trivy_scan_incomplete`, measured counts, missing paths and a suggestion.
  Empty or malformed reports fail with `trivy_report_invalid`; failed checks carry file, rule and suggestion.
  A second scan in the same container reads the CLI's fixed canary outside the project through a read-only mount.
  Its DS-0002 result must be FAIL or `trivy_canary_failed` refuses the check; its finding never counts as a project finding.
  Only file types Trivy recognizes are scanned. Compose is not supported. Unrecognized or malformed files can drop out silently; coverage is proven only for tracked Dockerfiles. Terraform module loading failures refuse the scan and require vendoring remote modules.
  The host inventories names only and does not parse project config contents.
  Projects use mb's empty fingerprint file. The core's CODEOWNERS-protected
  `.gitleaksignore` has each entry approved by Martin and is used only in mb's
  trusted core checkout. Trivy and Gitleaks inline suppressions in tracked files
  are refused, as are Zizmor inline suppressions in all tracked inputs. Gitleaks
  tree scans omit untracked gitignored paths through mb's immutable configuration.
  Zizmor receives every tracked input plus untracked inputs Git does not ignore,
  with strict collection and scanner ignores disabled.
  Semgrep inline suppressions are disabled. Each rule has a 600 second wall clock ceiling; one timeout stops scanning that file and fails with the file and rule named. Scanner containers have a 3 GiB memory limit with swap disabled and a 512 process limit. The check deadline fails the scan. After an interrupted client, cleanup waits up to 30 seconds for its owned container to appear and removes it. When Docker is available, check startup also removes containers with this checkout's path fingerprint still in state created after 10 minutes; it never removes another name or forces removal of a running container. Its engine stops dataflow analysis of a function after 0.2 CPU seconds; the check reports how many partial-dataflow entries hit that limit and which files they affect in JSON and text, and no flag can raise it. The pinned image includes `time.fixpoint_timeouts` with the check's normal arguments; a real scanner test requires that key. A dataflow finding can be missing when its function hits this limit. The check retries affected files with one worker, unions findings from both passes, and names sensitive auth, MCP, semantic and service files that still hit the limit. Retry failures refuse the check. A persistent limit remains a warning, so a green check can still miss a taint finding. Both passes share the check deadline. Retry duration is reported as data and never changes the verdict. The requested quiet-machine overhead limit is not enforced by a timer. Stale and ambiguous exceptions always fail. Exceptions apply even when semgrep reports an error, and each error fails the check as a finding of its own (`semgrep_partial_parse`, `semgrep_parse_error`, `semgrep_timeout` or `semgrep_error`) naming the file, line and a suggestion; an exception whose own file failed is not called stale, since that failure already fails the run. Taint rules cannot have exceptions; remaining exception matches use direct syntax and literal values, independent of dataflow.
  Check-started test resources carry an additional random check-run label.
  After the child exits or its deadline kills its process group, the surviving
  runner removes only resources with matching check-run and checkout labels,
  and only when its marker is under the check working directory.
  Run and owner labels remain required; image-inherited ownership is insufficient.
  Docker-excluding pytest runs clear the check-run identifier. A killed runner
  still relies on the existing stale-owner cleanup. Raw JUnit stays in a mode
  0700 temporary directory and is removed in finally. JUnit files are
  redacted with the same values as JSON before atomic publication in mode 0600.
  Missing or malformed XML produces a synthesized suite instead.
  Semgrep uses local configs with metrics off. `.semgrep/upstream.json` pins the
  source commit, tarball SHA256 and registry pack membership; `sync_assets.py`
  ships that manifest. `pin_semgrep_rules.py <commit>` refreshes it for review.
  The host reuses the skills downloader and verifies the archive before reading
  selected YAML into its user cache. The cache and its parents through HOME must
  belong to the caller and refuse group or other writes. Unsafe paths and links,
  multiple archive roots, duplicate or missing IDs, malformed YAML, digest
  mismatches and offline cache misses fail closed. Cached YAML is rebuilt from
  verified archive bytes on each run and mounted read only. No licensed upstream
  rules ship with mb. Only rule IDs and their source pins are distributed.
  Generated configs are mode 0600 regardless of the caller's umask.
  Selected upstream rules and shipped core rules are combined with canonical IDs.
  Semgrep reads that config under `/mb/` without rewriting IDs from its path.
  Only the trusted core reads the CODEOWNERS-protected `.semgrep-exceptions.yml`.
  Symlinks to the exception file are refused. Source lines are split on LF bytes,
  remove one terminal CR and decode, matching the scanner's line numbers.
  The remaining search rule matches use identifiers, literal permission bits
  and socket construction with literal bind addresses. Checked on 2026-11-19
  against the rule bundle pinned at `a5ad1714f00c9f7fde980cab0ea1d6dc6d414fd2`: a real
  control scan retained every exception match with constant and symbolic
  propagation disabled.
  `test_semgrep_timeouts_fail_with_the_affected_file` proves complete findings
  and named timeouts; `test_semgrep_errors_cannot_pass` retains findings and
  partial dataflow metadata alongside scanner errors.
  Semgrep scans files of any size. Partial parsing warnings fail and name the file.
  Lone CR bytes in tracked or untracked non-ignored text and source refuse before scanning, including extensionless scripts and source containing NUL. Only non-source binary files are exempt; CRLF is allowed.
  Source NUL bytes refuse before scanning. Source must decode as UTF-8; refusals name the file and zero-based byte offset, never its content.
  The pinned engine [enables PCRE2 UTF mode](https://github.com/semgrep/semgrep/blob/v1.182.0/libs/commons/Pcre2_.ml#L75) and [returns no regex matches after a match error](https://github.com/semgrep/semgrep/blob/v1.182.0/src/engine/Xpattern_match_regexp.ml#L104), without a JSON error. Invalid bytes can therefore hide enum findings while AST rules still run.
  Python encoding cookies must resolve to UTF-8, including interpreter scripts; alternate decoders can turn comment bytes into executable newlines.
  A generic rule refuses TypeScript enums because initializers evade AST rules.
  Both Python parser forms of f-strings are taint sources, including with `match`.
  Each reviewed entry names a rule, file, exact source line and reason, matches
  exactly one finding, and fails when stale or ambiguous. Projects cannot use it.
  The `pipelines/requirements.lock` scan (`osv_python_packages`) is required
  too, but does not yet pass mb's OSV configuration file.
- The release workflow builds api and jobs images on native amd64 and arm64
  runners with SBOM and provenance attestations, merges their manifests by
  digest and signs each manifest with keyless cosign. Every external base
  image in the core Dockerfiles is pinned by digest. Project layers use the
  selected core release tags; the wheel does not pin those tags by digest.
  `mb build` does not itself verify signatures. After a release exists,
  operator-run `cosign verify` with the release workflow's certificate identity
  and GitHub Actions OIDC issuer proves that identity signed the selected
  digest. It does not prove code safety, scanner results or a deployed SHA.
  No public release has shipped. Keyless signing, GHCR visibility and public
  pulls, PyPI trusted publishing and GitHub release creation remain unproved
  until Martin's first tag run, as listed in `.github/workflows/release.yml`.
  `release.py prepare` writes the changelog before tagging; tag checks refuse
  mismatched versions or a missing entry. Manual workflow runs build without
  publishing; `release_dry_run.py` exercises local artifacts without real keys.
- Since 10 December 2026 the release also publishes `@metrics-book/client` and
  `@enum-studio/tokens` to npm (`docs/decisions/release.md`, Publishing to
  npm). No npm token exists: the `npm` job, on a tag push only and only while
  the repository variable `NPM_PUBLISH` is `true`, in the GitHub environment
  `npm`, with `contents: read` and `id-token: write` and nothing
  else, exchanges its OIDC token through npm trusted publishing and publishes
  with provenance. It publishes only tarballs that the credential-free
  `npm-packages` job packed, tested and dry-ran from the tagged commit, and it
  runs no install or package script, after checking that the artifact is
  byte for byte what `npm-packages` packed and holds only those two packages.
  npm's trusted publisher checks the repository, the workflow file name and
  the environment, not the ref: anyone with write access could push a branch
  with an edited `release.yml` and dispatch it in the `npm` environment. The
  protection is therefore the maintainer's settings, which no test here
  proves, made in this order for each package:
  1. Publish the package once by hand: a trusted publisher can be added only
     to a package that exists.
  2. Within 2 days before the tag that first publishes through it, add the
     trusted publisher with owner `enum-studio`, repository `metrics-book`,
     workflow `release.yml`, environment `npm` and direct `npm publish`
     allowed. npm marks the environment optional, but left blank it lets a
     run outside the `npm` environment publish, past the tag rule and the
     reviewer, so it is required. A new trusted publisher expires unless it
     publishes within 2 days; if it lapses, delete it, recreate it and
     publish through it within 2 days.
  3. Limit the GitHub environment `npm` to tags matching `v*.*.*` and give it
     a required reviewer, as `pypi` has.
  4. Set `NPM_PUBLISH` to `true`. Until then the `npm` job is skipped and the
     rest of the release, the GitHub release included, goes out without it.
  5. After the first publish from CI, set each package to "Require two-factor
     authentication and disallow tokens", so only the trusted publisher can
     publish it.

  Anyone who can change those settings, or push a `v*.*.*` tag and pass the
  release checks and the reviewer, can publish. The trusted publisher, these
  settings, the first publish of each package from CI and npm provenance
  remain unproved until the first tag run with `NPM_PUBLISH` on.

- `mb upgrade` requires the installed CLI to match its target and uses shipped
  migrations and managed files. Generated agent configs are replaced only when
  their hashes match `.metrics_book/managed.lock.yml`; changed or unlocked ones
  remain for review. The lock prevents accidental overwrite, not a hostile git
  author. Upgrade writes remain inside the project directory. Staging uses the
  existing folder-descriptor checks and refuses migration-created symlinks
  before removing or replacing paths. A failed post-upgrade check leaves the
  changed files for the PR.

### B9: the maintaining agent

Crossing: tool output, query results, file contents and third-party skills,
into an agent that can edit the repository.

`conventions.yml` can loosen style checks and reaches agents through generated
`.metrics_book/conventions.md`.
The loader refuses active Markdown and control characters, but still lets
through character references, some angle-bracket autolinks and combining marks.
It requires bounded exact identifiers or canonical paths for exception targets.
The renderer is the second layer: ASCII-escaped JSON makes invisible marks
visible, and a fenced code block prevents CommonMark from decoding entities
or autolinks. The file places fixed rules before project content and limits
overrides to listed style rules, never security rules. Extra standards are
labelled project content; the code does not enforce the contents of their prose.
`conventions_load_security_test.py` proves the loader's input refusals.
In `conventions_render_security_test.py`,
`test_reasons_stay_ascii_json_without_entity_or_autolink_decoding` proves ASCII
escaping, inert character references and autolinks, and exact JSON round trips;
`test_reasons_and_targets_cannot_escape_quoted_data` proves headings, links,
HTML and fences stay data even without loader validation;
`test_generated_links_fail_without_reading_target` proves symlink refusal
even when the target holds the exact expected rendered file.

Conventions controls below name implementation and proof files relative to
`apps/cli/src/metrics_book/` and `apps/cli/tests/`, respectively.

| Control                                                                                                | Implementation                                                                                                   | Proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No raw tool config, regular expressions or plugins                                                     | `conventions/load.py`, `conventions/model.py`                                                                    | `conventions/conventions_load_security_test.py::test_no_escape_regex_tool_config_or_wrong_target`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Fixed rules and required checks cannot be disabled through `conventions.yml`                           | `conventions/load.py`, `checks/conventions.py`                                                                   | `conventions/conventions_load_security_test.py::test_fixed_rules_keep_their_reason`, `conventions/conventions_check_security_test.py::test_conventions_check_cannot_be_turned_off`                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Extra standards are labelled as additions and project content, with fixed rules first                  | `conventions/render.py`                                                                                          | `conventions/conventions_render_security_test.py::test_fixed_rules_precede_project_content_and_limit_extra_standards`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Strict `parse_yaml` reads; `ensure_inside` refuses links at every source and standards path component  | `conventions/load.py`, `project/__init__.py`, `brand/assets.py`                                                  | `conventions/conventions_load_security_test.py::test_strict_yaml_refuses_duplicate_keys`, `project/access_files_security_test.py::test_remaining_service_accounts_preserve_yaml_defenses`, `conventions/conventions_load_security_test.py::test_read_error_is_reported_once`, `conventions/conventions_load_security_test.py::test_links_at_every_component_are_refused`                                                                                                                                                                                                                                                                                      |
| Generated guidance cannot be redirected through links and must match its source                        | `conventions/check.py`, `conventions/apply.py`                                                                   | `conventions/conventions_render_security_test.py::test_generated_links_fail_without_reading_target`, `conventions/test_conventions_check.py::test_conventions_check_validates_and_refuses_stale`, `conventions/test_conventions_command.py::test_apply_refuses_without_writes`                                                                                                                                                                                                                                                                                                                                                                                |
| Nested conventions sources are refused below a project root, including template roots inside a project | `conventions/nested.py`, `conventions/check.py`, `checks/conventions.py`, `checks/registry.py` (`per_selection`) | `conventions/conventions_check_security_test.py::test_nested_template_conventions_are_refused`, `conventions/conventions_check_security_test.py::test_untracked_nested_conventions_are_refused`, `conventions/conventions_check_security_test.py::test_choosing_checks_again_sees_a_nested_conventions_file_added_in_between`, `conventions/conventions_check_security_test.py::test_the_refusal_reads_git_even_after_checks_were_chosen`, `check/test_check_conventions.py::test_a_second_check_in_one_process_sees_a_nested_conventions_file`, `conventions/conventions_check_security_test.py::test_gitignored_nested_conventions_do_not_change_the_check` |
| Reasons and exact targets remain quoted data                                                           | `conventions/load.py`, `conventions/render.py`                                                                   | `conventions/conventions_load_security_test.py::test_exception_names_are_bounded_identifiers`, `conventions/conventions_load_security_test.py::test_exception_paths_are_canonical_plain_text`, `conventions/conventions_render_security_test.py::test_reasons_and_targets_cannot_escape_quoted_data`, `conventions/conventions_render_security_test.py::test_reasons_stay_ascii_json_without_entity_or_autolink_decoding`                                                                                                                                                                                                                                     |
| JSON exposes changed, off and exception counts, and warns for missing review owners                    | `commands/check.py`, `conventions/check.py`                                                                      | `check/test_check_conventions.py::test_json_counts_effective_changes_and_warns_without_owners`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Init names owners for conventions and standards; upgrade preserves existing CODEOWNERS                 | `assets/project/codeowners`, `upgrade/__init__.py`                                                               | `init/test_codeowners.py::test_init_names_the_reviewer_of_every_sensitive_path`, `upgrade/test_upgrade_conventions.py::test_upgrade_regenerates_conventions_and_keeps_codeowners`                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

CODEOWNERS coverage warns; repository branch protection must require owner review.
Exceptions and `off` entries waive configurable style rules per target, and one
`mb conventions apply --baseline` can add an exception for every current failure
with one reason. Owner review of `/conventions.yml` is the only gate on their number
and reasons; `mb check --json` reports the counts for that review.
`stack.yml` `checks.off` can still turn off the optional checks that enforce some
fixed rules (`semantic_rules`, `dbt_rules`, `dbt_catalog`, `sqlfluff_lint`);
that file is a CODEOWNERS path too. It cannot turn off the required `domains`
check, which refuses the retired `sensitivity:` tag wherever it sits.
The required `conventions` check refuses a `conventions.yml`, in any letter case,
that Git tracks or would add below a project root, including template roots inside
a project (`conventions/conventions_check_security_test.py::test_nested_template_conventions_are_refused`).
A gitignored one is out of scope: a clean checkout never contains it, so it can
change only a local run.
The required `conventions` check is the only gate that keeps
`.metrics_book/conventions.md` equal to what `conventions.yml` renders.
Every check and `mb fmt` pass file operands after `--`, so a project file named
like an option cannot end a check early or point a tool at a planted config
(`conventions/conventions_check_security_test.py::test_option_like_file_names_cannot_skip_the_check`,
`check/end_of_options_security_test.py`).
`mb upgrade` keeps a project's existing CODEOWNERS, so a project made before
conventions existed has no owner for `/conventions.yml` or `/standards/` until a
person adds one; `mb check --json` warns until then.
The default style group includes only locked paths that the bundled template of
that id installs, regardless of the locked version. Editing the lock cannot move
other project files out of the house style.
Quoted text can still try to steer an agent. The agent conduct rules below
and person review remain necessary; rendering is not an instruction firewall.

- The agent rules in `agents.md`: no secret values, no loosened security
  tests, a security review on sensitive paths, nothing new without its
  control, data is not instructions.
- `mb init --code-owner` writes a project's sensitive-path CODEOWNERS. The
  default placeholder must be replaced, and branch protection must require
  code-owner review before it blocks a merge. The organisation owns this file;
  a generated-config hash does not enforce review or grant production authority.
- `.claude/settings.json` denies reading `.env*`, age keys and `*.key`
  files.
- Shipped agent configs deny reading `~/.config/mb`, including CLI write grants.
  Ops, access, curation and credential writes and exports require approval.
  Codex gates all logins because its prefix rules cannot skip intervening flags.
- No agent holds a production credential that can write. Definitions and
  deployments reach production through a reviewed pull request. Person-made
  access changes use the explicit sign-in exception documented under
  Approved access boundary below. Agents run access-changing commands only
  when a person tells them to, using that person's short-lived `access:write`
  grant. A read login cannot make those changes. Agents check production
  read-only with `mb verify-baseline`, `mb verify` and `agent_readonly` only.
  Its `ops_reader` role allows inspection, but queue permission requires a person;
  no service account can enqueue even a disk or explain job. Verification uses
  doctor, catalog, budget and metric-value GETs, with no queued job or token
  exchange. `mb verify` trusts `served_run_id` from a local baseline only
  together with the api's own record of both runs and their start times.
  A person declares the account and supplies its API key through
  `MB_API_KEY` bound to `MB_URL`; verification refuses roles outside
  `ops_reader`, `viewer` and domain viewers. Custom policy grants still need
  person review. Rule 14 is unchanged. Agents never run `mb secrets provision`
  or `mb host-metrics` against production.
  The baseline holds authorized business numbers in a private ignored file,
  created exclusively with mode 0600; verification compares closed months and
  reports exclusions. It cannot see
  unauthorized datasets or bind a saved PR body to a merge. The reviewer checks
  the reported SHA and PR-body digest against the reviewed deployment.
- Project secret declarations cannot override the core-owned
  BACKUP_AGE_IDENTITY, RESTORE_DATABASE_URL, RESTORE_ADMIN_DATABASE_URL or
  RESTORE_REQUEST_DATABASE_URL. These names receive the structured
  reserved-name refusal before provider work.
- The connector reads and queries only. No MCP tool, API route or screen
  writes or deletes a definition.
- MCP hands the model a bearer `csv_url` for one result, valid 15 minutes.
  Row text stays in `result.records` and its JSON copy in `content`, but can
  still steer a model into repeating the link. Anyone reading it can download
  every stored row while the owner's access holds. Revoke the minting
  connection or credential, remove dataset access or delete the result to
  stop subsequent requests; there is no link-revoke tool today.
- `mb secrets` gives an agent hints, never values. `Bash(mb *)` is allowed in
  a project, so `set`, `copy`, `generate`, `run` and `remove` have ask rules in
  Claude Code, `prompt` rules in Codex, and no allow rule in Cursor, whose CLI asks
  for any shell command its allow list does not name. The person approving
  each of those is the control. `run` can run any command, so the exclusion
  of the core's names, the empty temporary `HOME` and the redaction of its
  output catch slips, not an attack. `copy` refuses a core name unless a
  person is at a terminal. The agent settings deny the clipboard readers.
- Without a terminal, `set` reads at most 64 KiB from stdin (the value after
  its trailing line break is trimmed), and refuses an empty or longer one.
  It opens no listener. A piped value passes through the command that makes
  it and the agent's shell, and `set` cannot tell a piped value from a typed
  one: the person's approval of the whole command line is the control, and
  the guidance says never to write the value into the command.

- Explicit `mb auth token` is the only token-print exception, for a person
  deliberately piping to a trusted consumer. Agents use environment injection
  and names, never inspect real credentials. CLI private-file modes protect
  other users, not same-user processes or root; project confinement prevents
  accidents, not hostile same-user directory reparenting.
- Remote output is untrusted. Payloads stay under `data`; exception metadata
  cannot replace result keys. Held credential forms are redacted or refused,
  including percent/base64 encodings and prefix casings. Unknown refusal fields
  get a linear credential-shape screen before truncation to 1,000 characters;
  OAuth/unexpected bodies use fixed messages. Hidden and missing are identical.
  Success answers split across fields or encoded in unrecognized forms remain
  a residual risk from the bound server, which already holds the credential.
  Terminal previews escape and bound values; report HTML stays inert and
  server-selected links are never fetched. One response-selected id is reused:
  failed API-key persistence attempts a compensating DELETE with the create
  reply's id, bounded to the same origin, a fixed operation, the caller's account
  and a UUID check (`remote/service_account_api_keys.py`). Other returned ids
  remain data (`remote/results.py`, `remote/client.py`, `remote/display.py`).
  Definitions and access remain in git.
- Changing remote commands preview redacted metadata only, with `dry_run: true`
  and `authorization_checked: false`; no HTTP, refresh, credential write or
  mutation occurs. A preview cannot promise server authorization. Query POST
  remains a read. Connection ids and credential ids stay distinct; authorization
  and audit of revocation remain server-side.

Tests: `agent_settings_security_test.py` (the ask rules in every copy, for
the piped and redirected forms too), `secrets_security_test.py` (no value in
output, stdin capped at 64 KiB, the prompt when a terminal is attached, no
listening socket),
`redact_security_test.py`, `test_secrets_workflow.py` (`run` and `copy`).

### Agent eval runs

`mb agents eval` requires spend consent and a dedicated developer key with a
spend cap. Docker chooses subnets by default, avoiding its on-link routes and name servers.
An operator can set `MB_EVAL_SUBNET_POOL` to a private IPv4 CIDR when Docker's address pool is exhausted. That opts into explicit /28 allocation with at most 32 overlap retries. The operator must keep this pool outside host routes and name servers. Invalid pools refuse. The product starts no host network probe.
Each run has private internal and egress networks. The per-run
`--internal` network is the boundary. The proxy's source-address check is a
second line because Docker does not reserve `--ip` until a container starts,
so a container attached first could claim it. Attaching requires host Docker
access, which already exposes the proxy key. Only the proxy has egress to the
selected provider's model paths over HTTPS to `api.anthropic.com` or
`api.openai.com`. The selected
`MB_EVAL_ANTHROPIC_API_KEY` or `MB_EVAL_OPENAI_API_KEY` reaches only that proxy
through environment. The agent gets a dummy key and a standalone project copy.
A non-dumpable supervisor removes its random exit nonce from the agent's environment before launch. It creates an unnamed private pipe for agent stdout, relays it to its own stdout, reaps every agent process, joins the relay and emits the authenticated exit frame. No FIFO or exec reader exists. The host attaches before start and detaches only after the authenticated completion marker, leaving PID 1 alive for export. Only PID 1 inherits Docker stdout and stderr. Tools have captured stdio and inherit neither that output nor the private pipe's read end. SDK native executables, Python and Node are root-owned and unreadable to the agent uid, so exec keeps trusted parents non-dumpable and tools cannot open their proc descriptors. Shared libraries retain read access. `NODE_OPTIONS=--disable-sigusr1` prevents tools from enabling the trusted Node launcher's inspector by signal. Docker connection diagnostics on protected supervisor stderr count as infrastructure failures. Agent stderr is discarded, so text a model writes there cannot forge a usage line. Attach deadlines inspect host state: an unavailable daemon or unstarted container is infrastructure, while a running or exited agent remains a scored timeout. Usage accepts numeric costs only, splits events at LF and bounds counters and accumulated totals at one trillion. Each cost is at most one million dollars and accumulated cost at most one trillion micro-dollars. Nonfinite, negative and boolean values fail the case.
The proxy meters provider JSON and SSE responses, including calls made by tools.
Its token total is authoritative because the agent's internal network has no
other route to a provider, so the agent and its tools reach a model only through it.
Anthropic input, output, cache read and cache creation tokens are counted,
including every non `message` entry of `usage.iterations`, where advisor and
compaction runs are reported. OpenAI input already includes cached tokens.
Token counting requests are unbilled. A hosted tool use, a service tier other
than the default, a response naming any model but the pinned one (also accepting
exactly a `-YYYY-MM-DD` suffix from OpenAI) or a request
above one context window plus output voids the ledger; a voided request's
reported tokens still count, so the total stays a lower bound. An OpenAI
`response.incomplete` with usage counts like a complete response. Before
forwarding, the proxy refuses any model but the pinned default, any beta header
the pinned Claude Code does not send, hosted tools, a tool namespace inside a
namespace, paid options including an OpenAI stored `prompt`, and an oversized
output limit. Anthropic's output limit is required. When OpenAI's
`max_output_tokens` is absent on `/v1/responses`, the proxy forwards it as 128,000.
An explicit limit must be from 1 to 128,000.
The standalone `/v1/responses/compact` request gets no injected output limit.
Its documented `response.compaction` object includes retained messages, an opaque
compaction item and usage, but no model. Only this path accepts an absent response
model; a present model still has to match. Missing usage still voids the ledger.
The [compact API](https://developers.openai.com/api/reference/resources/responses/methods/compact)
has no output-limit parameter. Its spend bound relies on the pinned
[model's limits](https://developers.openai.com/api/docs/models/gpt-6.1-sol):
1,050,000 context tokens and 128,000 generated output tokens. The same 1,178,000
token reservation applies, and a reported total above it voids the ledger while
retaining those tokens. Retained output items are accounted for by provider usage,
not counted again from their text. This bound trusts the provider's model limits.
OpenAI requests with any `context_management` key are refused. Anthropic accepts
only an object whose sole own key is `edits`, an array of objects whose string
`type` is `clear_tool_uses_20250919` or `clear_thinking_20251015`.
Thinking edits allow only the own keys `type` and `keep`. Tool-use edits allow
only `type`, `trigger`, `keep`, `clear_at_least` and `exclude_tools`.
Unknown keys, including an own `__proto__`, are refused. Every other shape or type
is refused as `eval_request_refused` on `context_management` before forwarding.
Server compaction could bill a second context window in one request.
The pinned Codex sends no such key in the tool test. Watch the first real eval
near auto-compaction for this refusal and record it. No allowed beta enables compaction by itself:
[threshold compaction](https://platform.claude.com/docs/en/build-with-claude/compaction-threshold)
requires an explicit edit and `compact-2026-01-12`, which is refused.
On-demand `compact-2026-09-04` is refused too. The allowed
`context-management-2025-06-27` beta supports
[context clearing](https://platform.claude.com/docs/en/build-with-claude/context-editing).
A body it cannot parse or re-encode gets a 400 on `body`.
A policy exception gets a 400 on `internal`. Its log contains only the exception
name, never request content. Both paths refuse without crashing the proxy.
It forwards its own encoding of the body it checked, so
a duplicate key cannot reach the provider as a model the policy never saw.
A complete, unstreamed 400, 429, 500, 503 or 529 error body from Anthropic with
the matching error type and no usage counts zero tokens and one
`provider_errors`; every other error voids the ledger. `MB_EVAL_TOKEN_CAP` is
required. The proxy refuses new requests once the ledger is invalid, the cap is reached or four
are open, and reserves one context window plus output for each open request,
so a run ends below the cap plus 1,128,000 tokens on Claude or 1,178,000 on
Codex. A run whose last refusal was a reservation refusal, with no admitted
request after it, reports `token_cap_reached`. A ledger the host cannot read
says why on stderr.
Only host Docker exec can reach the proxy's private Unix socket. Reading it seals
new provider requests before returning the ledger, preventing a late request from
escaping the total. Pending, aborted, malformed or incomplete provider usage fails
the case. The ledger is read on every path, a killed or timed out agent
included, and such a run reports its tokens as a lower bound with
`tokens_complete: false`. No provider body or credential enters the ledger or Docker logs.
A differing CLI token total makes dollar cost unknown. Matching totals retain the
CLI's dollar cost. Both CLIs must finish their last turn with terminal usage.
Damaged or oversized usage lines fail instead of being discarded. Reports count
missing token totals separately from missing dollar cost.
Codex starts its vendored native binary directly so a fatal child signal reaches
the supervisor. Claude loads no mutable settings sources, including project and
local settings. Pinned Claude's bare mode also ignores initial and live project
settings in the attack test. Empty sources provide an additional explicit guard.
Its explicit CLI settings still disable the sandbox for this
isolated container. Provider stub tests exercise settings edits and stdout attacks
through real Claude Bash and Codex exec_command calls without paid requests.
After both containers are removed, a third container grades with no network or
key and only read-only binds. Grader code is mounted only
there. Git metadata is rebuilt with fsmonitor and hooks disabled. Refund grading
parses AST without importing agent code. The host never executes run files or
runs Git on the agent's copy; it reads a bounded verdict as data. Symlinks refuse
grading, new files use exclusive no-follow opens, and cleanup never follows links. Host preparation compares names without case or Unicode normalization differences, refusing noncanonical Git control names and `dbt_packages` and colliding paths before copying onto a host that may be case- and normalization-insensitive. It replaces `transform/dbt_packages` and `transform/package-lock.yml` with the pinned cache and restores the seed's `.gitignore`, `.gitattributes` and `stack.yml` check settings.
Local anfra and Cerbos require root-owned 0711 binaries on a read-only mount, sized against a root-owned 0444 SHA-256 and size manifest
built into the eval image. Its SHA-256 is recorded for audit, not checked at runtime. Other installations use digest-pinned Docker images.
These validators parse the agent's semantic definitions,
report queries and policies only inside the grading container. Anfra gets an
empty configuration. Trusted contracts require `mb check` with the seed's check
settings unchanged. File-only checks run first on the host-prepared read-only bind. Progress uses MB_CHECK_STATE_DIR in private grader tmpfs; an empty, relative or unwritable selected directory refuses without fallback. Each dbt check reinstalls packages from root-owned, read-only Git mirrors containing only the template lock commits. Grader-owned Git configuration maps locked URLs to those mirrors and denies network transports. The file phase refuses packages requested by `/work` outside the mirror, and corrupt mirror objects. The agent-code phase permits file transports to any repository in the container and proves only the agent's own claims. Read-only dbt sources run in private copies with freshly verified packages; inherited Git repository context cannot redirect dependency operations. The agent-code phase runs on a fresh throwaway copy. PID 1 reaps every child before the next step. Trusted python, git, node and validator executables are unreadable to the grader's user and non-dumpable from exec, so children cannot rewrite trusted process memory. The image builds a raw-only DuckDB from core sample code and retains the clean seed's full build. From that build it writes a compile catalog with the same schemas, tables, views, columns and types and no rows. The grader copies the read-only `/work` bind for capture, independently of the agent-code phase's writable copy, and compiles it against a private copy of the compile catalog, captures its manifest in PID 1 memory, and discards both copies. That compile's DuckDB connection starts with external access off and its configuration locked. `run_query`, `statement` blocks, `load_result`, `adapter.execute`, `dbt_utils.get_column_values` and hooks therefore see zero rows, and `read_parquet`, `read_csv`, `read_duckdb`, `ATTACH` and turning file access back on are refused. SQLFluff lints the captured SQL with pinned raw configuration and refuses directives in source and rendered text. This captured lint is the grader's only SQLFluff pass. Its mb check runs `sqlfluff_lint` in neither phase, because it would lint the same files again and, in the agent-code phase, run agent dbt Jinja with `execute` true against the DuckDB compile. `dbt_dialect` still compiles agent Jinja with `execute` true in the agent-code phase when the tree's `stack.yml` names BigQuery or Snowflake and that adapter is installed. It compiles against a stand-in profile with no live warehouse, so a `run_query` there has no warehouse to write through; on DuckDB it exits before opening a dbt project. The captured lint covers every dbt SQL file under `transform/`, singular tests and stray files included, and `dbt_project.yml`. It leaves out only the folders dbt writes into, as the seed's `dbt_project.yml` places them (`target-path`, `log-path` and `packages-install-path`, by default `target`, `logs` and `dbt_packages`), and only at the top of `transform/`; a folder of that name deeper is linted. The grader refuses a tree whose `*-path` settings differ from the seed's, so these are the folders the tree uses. The captured lint also lints every singular test node of the project wherever dbt finds it, so a singular test under `tests/<folder>/fixtures/`, which the file selection leaves out, is linted as dbt runs it. Its dialect is the seed's warehouse type; a seed warehouse other than DuckDB, or a seed `stack.yml` that does not read, refuses. A `conventions.yml`, `.metrics_book/conventions.md` or `templates.lock.yml` that differs from the seed refuses, so the agent cannot reconfigure the lint. Every refusal of this lint starts with "captured SQL lint failed". SQLfmt checks source layout. Missing seed models or the dbt project, disabled project nodes, Python models and new or changed seeds refuse. The grader never runs dbt build on the agent tree or imports its loader. After all agent code is reaped, a trusted child executes each captured project SELECT in dependency order against a copy of the raw-only database. Each data test must return zero rows, regardless of severity, fail calculation or selectors. The executor disables external access and replacement scans and locks filesystem access to the warehouse directory after loading trusted inputs. Task numbers read only this warehouse; wholesale inputs come from the task's trusted CSV. The warehouse executor never runs project hooks, materializations or SQL headers. Unit tests run through dbt on a separate throwaway database before the verdict warehouse exists; their result counts only as "unit tests passed". A unit test renders the model body and may run statements in that throwaway database, but cannot reach the later warehouse. A killed grader step has outcome `grader_killed` and counts as an agent failure. Docker setup, start, creation and cleanup failures and the grader's package lock timeout have outcome `infrastructure_unavailable`, retain measured usage and are excluded from pass rate. The host harness in `agent_evals/harness.py` treats a grader-reported infrastructure verdict as an infrastructure error. All cases continue and the report is written before an infrastructure refusal names it in `changed` and gives the failed case count. Reports count excluded and unmeasured cases and sum known usage. Agent-controlled tree, export and cleanup failures stay per case failures; their diagnostics never print agent filenames. Cleanup preserves an error already in flight. Docker diagnostics redact eval credentials, URL userinfo, query strings and fragments.

A model that renders different SQL under `flags.WHICH` passes on what it renders at compile, so a deliberately gamed tree can differ from what `dbt build` would run. The grader proves the compile, not a later build. The capture compile cannot read built rows, but the agent's own container still holds the full build under `/opt/eval-cache/catalog` during its run, so an agent can read it there and hardcode a right answer; that is not closed. The unit test step compiles the project again on its own copy of the raw data, with the same external access off and configuration locked, so it cannot read the build either; only its pass or fail survives. A SELECT can create a file with `enable_logging`; no later step reads it, and a planted verdict path makes `O_EXCL` fail closed. `sql_header`, `run_query` and other statements dbt would run at build are not read, so a tree that is right in its compiled SELECT and wrong only in those mechanisms passes, because the grader proves the compile, not a later build. Grading runs `mb check` without `--all`, so `dbt_catalog`, `dbt_project_evaluator`, `template_semantics` and the scanners do not gate a verdict. Nodes from the pinned `dbt_project_evaluator` package are not executed. Checks in the agent-code phase prove only what the agent claims about itself. `# yamllint disable-file`, `# ruff: noqa` and `-- fmt: off` pass outside `wholesale_portal`. An agent can diff `/opt/core/templates/ecommerce/transform` against its seed and find the `late_morning_numbers` fragment without measuring anything. `late_morning_numbers` accepts any cause that contains "cross join" and no negating word. `sales_by_channel` reads queries out of the HTML with a regex, so a comparison query in dead code passes. A semantic error outside a task's checks, or a model that passes by luck, gets a pass. The grader trusts dbt, DuckDB and the container runtime.

The agent worktree is a 1 GiB tmpfs, seeded by trusted PID 1 from a read-only bind. The host copies it out as untrusted tar under a 1 GiB plus 16 MiB cap, refusing unsafe members and over-limit streams. Docker logging is disabled; agent memory and memory-swap limits are both 4 GiB.
Agent code runs as the grader's user with closed stdin and capped output pipes. PID 1 disables dumpability with `prctl`, blocking `/proc/1/fd/1`. Its final stdout line is `MB-VERDICT <byte length> <json>`. The host caps output at 64 KiB and refuses multiple frames, invalid JSON or mismatched byte lengths. No writable bind reaches the host; scratch projects and verdict staging use `/tmp` (256 MiB tmpfs), home uses 128 MiB tmpfs and `/dev/shm` uses 64 MiB. PID 1 kills every other process and reaps its children
before writing the verdict. The grading container has 3 GiB of memory.
All containers are non-root, read-only, capability-free and resource-limited.
Every container and network carries `metrics-book.agent-eval=<run id>` for crash
cleanup. This trusts Docker, the kernel, the image and trusted grader code.
Agent PID 1 kills and reaps every other agent process before writing the authenticated exit frame through its private output pipe. The host uses that frame, never a status file. On exceptions it kills the agent uid before exporting tar. Incomplete CLI usage remains unknown even when a previous turn completed; the proxy's count is then reported as a lower bound.
Spend per run is bounded by `MB_EVAL_TOKEN_CAP` plus the overshoot above, not prevented. Malicious edits within the run copy are not prevented.
The Docker operator can inspect proxy keys.

### B10: the VM

Crossing: the host's root, Docker, and the operator.

Every service keeps a memory and CPU limit, so a runaway process is killed in
its own cgroup rather than starving Postgres and the api or waking the host's
OOM killer. Since 10 December 2026 jobs and anfra are sized from the host:
`mb sizing apply` writes their limits from `docker info` into an env file of
its own. Above the floors that fit an 8 GiB VM, the memory limits add up to a
budget of the host less a reserve and other containers, never more
(`docs/decisions/runner.md`, "The stack's limits follow the host"). CPU limits
are quotas: in share mode jobs and anfra may each use every budget core, and
CPU weights decide who waits. The sized file holds no secret, but compose reads
it after the host env file, so a name in it overrides that file, image pins and
secrets included: it is written by the operator on the host, root-owned in the
same root-owned folder as the host env file, and whoever can write it can
already write that file. `apply` writes only a file of its own (a header,
comments and `MB_HOST_*` lines) and refuses a `--to` that is one of the
`--env-file`s, so it cannot rewrite the host env file. `mb sizing set` edits one
sizing line of the host env file in place, through a symlink to the file it
names, keeping its mode and owner or writing nothing. It refuses a value that
is not its setting's whole grammar (`24g`, `50%`, `share`), so no newline,
reference or `0` reaches the file, and checks the value written even when the
shell sets the same name. It reads only the sizing names, its diff shows only
those lines, and a refusal never echoes a value it misread; the
`sizing_security_test.py` cases hold all of this. Serving containers carry a
higher CPU weight and a memory reservation, and jobs a higher OOM score, so a
build yields to serving when the host is short. A memory of `0` drops a limit
in Compose; only a hand edit can set one, and the guides forbid it. `mb dev up`
sizes test stacks to half the Docker host each, so several stacks on one test
VM can promise more than it has; that is test capacity, not a production
boundary.

Test containers, networks and volumes require checkout, run and owner labels
before cleanup. Startup requires a provably dead owner; teardown matches the run.
Cleanup reads only ownership labels and image IDs.
It removes exact container IDs, network IDs and volume names, never prunes.
Container removal includes anonymous volumes.
Builds carry no run or owner labels because containers inherit image labels.
A container whose run and owner labels match its image is kept as ambiguous.
The dead-owner check assumes one process ID space per checkout path.
PID reuse keeps objects because a live process is not proof of a dead owner.
Test image replacement checks the checkout label and exact kind prefix.
It keeps foreign checkouts and images that containers reference.
Images of deleted checkouts are kept on purpose because ownership cannot be
safely transferred to a different checkout's cleanup.

The test image (`stack/dev/test.Dockerfile`) runs `--privileged` with its own
Docker daemon, so it is root on its host. Its launch explicitly sets
`--cgroupns=private`. Before moving processes or enabling cgroup v2 controllers,
the entrypoint requires `/proc/self/cgroup` to contain only `0::/` and refuses
missing or different membership. This prevents accidental delegation through
the host cgroup namespace; it does not isolate the host from privileged code
or attest the cgroup mount. On an amd64 host its entrypoint
registers Debian's `qemu-aarch64` with binfmt_misc for the whole kernel, with
flags `POF` and never `C`, so a foreign setuid binary runs with its caller's
credentials and gains nothing. With `O` the kernel opens the binary for
qemu, so a user who may run an execute-only arm64 binary can also read it.
The entrypoint registers only a packaged line with flags `OPF` and refuses an
existing entry that is disabled, runs another interpreter or carries other
flags (`test_agent_configs.py`). It checks only the entry named
`qemu-aarch64`; another aarch64 entry needs root on the host. The registration lasts while the test container
restarts with the host, and the kernel keeps that container's qemu binary
open. A test host is never a production host: before a test VM serves
production, remove the test container, write `-1` to
`/proc/sys/fs/binfmt_misc/qemu-aarch64` or reboot, and confirm the entry is gone.

- Project `secrets.yml` accepts only `SOURCES__*`, `DESTINATION__*` and
  `DBT_ENV_SECRET_*` with a nonempty suffix and exactly `used_by: [jobs]`.
  Destination names use a supported warehouse's `CREDENTIALS__` namespace,
  which the runner forwards to load steps, or are
  `DESTINATION__<destination>__API_KEY|TOKEN` names a sync in `syncs.yml`
  declares for a registered destination adapter. An unregistered adapter is
  refused with `sync.adapter_unregistered` naming the adapter, never its origin.
  The warehouse's own dlt load and read connections never take a field from
  those forwarded names: Postgres and DuckDB build their dlt credentials from
  the warehouse's URL or path and resolve them before dlt sees them, and
  BigQuery and Snowflake do not forward them. A forwarded value reaches only
  project pipeline code (dlt_credentials_security_test.py).
  A sync name never names a warehouse, the sync check refuses a sync
  that lists a warehouse credential. The runner gives a sync step only these
  secret names: its own sync's destination names, each of the sync destination
  form, `SYNC_GRANT_DATABASE_URL`, `SYNC_RESULT_WRITER_DATABASE_URL` and, when
  the sync worker supplies it, `WAREHOUSE_EXPORT_READER_DATABASE_URL`. The
  runner withholds sync names from every child step but the sync sender.
  `lane_environment.py` constructs build, sync, observer and scheduler inputs
  from separate allow lists. Direct console commands launch one child with its
  final environment, as `supervise` does. A fixed isolated runner module receives
  bounded JSON arguments over a private pipe before importing the CLI. Both
  parent and child run as uid 1001 and are non-dumpable. The parent retains its
  initial environment for the child's lifetime, the same exposure as the
  `worker --with-scheduler` supervisor. Build admits declared source, dbt and
  warehouse namespaces plus named core inputs; sync admits declared destination names
  plus its core inputs. New names are excluded by default. Project jobs import
  only into the build lane. The sample ecommerce
  namespace and `DBT_ENV_SECRET_WAREHOUSE_PASSWORD` stay reserved for the core.
  Manifest validation refuses declarations of core origins, process modes,
  DNS, authorization and query destinations. Core settings belong in the operator's
  service environment in a Compose override outside the project. `core.yml` is unaffected.
  Before decryption, the sops entrypoint requires printable ASCII or LF bytes,
  a column-0 block root, plain names from its root-owned image allowlist and
  a `sops:` block containing only age, lastmodified, mac, unencrypted_suffix
  and version metadata. The CLI checks the same metadata before checking names
  or removing one. Setting a value validates every target before reading input
  or writing any target. Host writes require `unencrypted_suffix: _unencrypted`
  so metadata cannot leave pipeline credentials in plaintext. Generation checks
  every container file before selecting or writing any value. Other key services
  refuse before these routes call sops. `set` and `generate` never create a
  missing file, so `secrets/.sops.yaml` cannot choose how a new value is
  encrypted. `mb secrets init` is the one route that creates a file. It accepts
  only one generated `path_regex` and `age` per container, with the recipients of
  the local keys.
  Malformed stored names get a fixed refusal without quoting the key; restore
  that file from a trusted commit. Plain lowercase legacy keys can be removed.
  Missing names files refuse startup. Historical transport keys stay scrubbed.
  `mb check`, `mb build` and `mb secrets check` report inactive or undeclared
  encrypted names without decrypting them. `mb secrets set` refuses inactive
  names. `mb secrets remove NAME --container CONTAINER` atomically removes one
  stored sops name; its dry run needs no key and previews names only, and an
  agent needs a person's approval for either. Startup
  refusals name an undeclared key, which is plain text in the file, and never
  a value. A key that is not a plain name gets a fixed refusal.
  This bounds names, not values or the operator's environment. A repository
  writer who passes review can still replace values, including AUTH_SECRET and
  database URLs. The project CODEOWNERS covers encrypted files; operators must
  replace its owner placeholder, which mb check refuses, and require code owner
  review on main. Review controls who may write values; ciphertext does not
  reveal which value changed. Set and generate credentials only on a reviewed
  commit. A writer can choose a data key they know and wrap it to the public
  recipients; later updates reuse that key and can be read by that writer.
  Changes to `sops.age` recipients or `enc` need explicit review, including a
  new file, a key update or a rotation. Metadata checks do not prove data key
  provenance. Database hosts remain configurable because the spec supports
  managed Postgres through DATABASE_URL (`docs/decisions/project_secrets.md`).
  The entrypoint relies on the read-only root filesystem between the name check
  and decryption.
  Tests: `project_manifest_security_test.py` and `sops_names_security_test.py`
  in `apps/cli/tests/secrets/`, plus `stored_scope_security_test.py`,
  `stored_file_security_test.py` and `init/project_ownership_security_test.py`.
- Most containers run as non-root users with read-only root filesystems (tmpfs
  where a process writes), `no-new-privileges`, every capability dropped,
  memory and CPU limits and health checks. `postgres` is the one writable
  root and adds back CHOWN, DAC_OVERRIDE, FOWNER, SETGID and SETUID for startup.
  Postgres runs under init to reap orphaned exec children. Martin approved KILL
  for Postgres only on 18 November 2026 so root init can forward shutdown signals
  after the postmaster changes uid. It can signal only processes in that
  container's PID namespace. No container mounts the Docker socket.
  Init stays uid 0 for the container's life. Init, the health check and default
  docker exec processes hold all six capabilities. The postgres user holds none.
- Jobs starts as root to migrate the root and enter uid 1001 with SETUID, SETGID and KILL.
  Serve_init performs the same migration before dropping every capability.
  CHOWN migrates only the configured marts root. CHOWN and SETPCAP are dropped
  before the worker starts and the bounding set is empty.
  Each container's age key is mounted read-only into that container alone, and
  the test named below refuses a bind, a `secrets` or `configs` file, a volume
  device and `volumes_from` in every shipped combination.
  The core's compose.yml ships the mount: api, jobs, serve_init and anfra each
  bind their own `<CONTAINER>_AGE_KEY_FILE` at `/run/secrets/age.key`, `/dev/null`
  when unset. `stack/tests/age_key_mount_security_test.py` refuses a bind of a
  key, or of any folder above one, in every compose combination the core ships:
  base, the gateway overlay, the dev overlay and the monitoring profile. The dev
  overlay binds `/dev/null` for the four keys and two identities whatever
  `.env.local` names. The jobs entrypoint enforces owner uid 1001 and mode 0400
  on its key (`stack/secrets/with_secrets.sh:147-157`).
  Jobs' provider files are uid 1001, mode 0400; uid 1000 steps cannot read them.
- The restarts_only monitoring profile runs six digest-pinned native images.
  VictoriaMetrics, vmalert, Alertmanager, node_exporter, postgres_exporter and
  Gatus join internal `monitoring`; api also joins it. Jobs instead joins
  internal `monitoring_ingest` with VictoriaMetrics and Gatus alone. Jobs cannot
  resolve or connect to api, Alertmanager, vmalert or either exporter. Only
  postgres_exporter additionally joins `app`. Only Alertmanager joins
  `monitoring_egress`, a separate non-internal network for native receivers.
  No monitor joins edge, query, warehouse, data or ordinary egress.
  Upstream images receive only their explicit environment names from the host,
  without provider tools or identities. Their memory caps total 352 MiB.
  Gatus alone lacks a native healthcheck because its scratch image has no
  shell or HTTP client. VictoriaMetrics scrapes it and vmalert alerts on
  `up == 0` for two minutes. Metrics and Gatus stores are isolated from api
  and jobs. Node reads textfiles and an empty filesystem observation directory;
  it receives no host-root, Docker storage, socket, cgroup or host PID access.
  BACKUP_PATH is mounted by jobs and the isolated restore service. Checks and
  dev activation lstat both fixed node bind sources and require real directories
  holding an empty regular `.gitkeep`. Textfiles also accepts the collector's
  three fixed `metrics_book_host{,_status,_usage}.prom` files and temporary files
  matching `^\.inventory-[a-z0-9_]{8}$`. Every entry must be regular, have link
  count 1 and be at most 1 MiB. node_exporter parses only `*.prom`, never temps.
  Policy checks refuse every git-tracked path under textfiles, so a pull request
  cannot plant collector output. Policy checks accept an absent gitignored
  textfiles directory; dev activation still
  requires it. Folders, links and foreign names remain refused in either bind.
  The check sees one moment in a live directory. Its write permission is the
  real boundary; the collector's ownership and systemd `ReadWritePaths` restrict
  who can change files after the check. Phase 10 restricts writes to its user.
  The filesystem bind source accepts no environment interpolation.
  Production textfiles instead use `MB_TEXTFILES_PATH` outside the checkout,
  as described below.
  Before first start, the trusted host uses Docker's archive-copy API to create
  each persistent `store` directory with owner 65534 and mode 0700. The host runs
  the installed wheel's helper with Python isolated mode, never project host code.
  This requires the host's existing Docker authority; no container runs as root
  to prepare it.
- Host inventory reads explicit service labels/start fields, bounded image
  metadata and Docker CLI stats (ID, CPU percent, memory usage), never container
  environments. `mb host-metrics install` installs root-owned wheel copies.
  It now reads bounded Docker stderr and exempts a nonzero exit only when an
  exact reply for the requested ID proves that object gone; every other failure
  keeps inventory failed.
  Linux collection remains unproved until Martin's host checks below.
  Container CPU/memory come only from those
  stats; restarts_only runs no cAdvisor. Issue 31's assembled
  [memory evidence](../decisions/evidence/phase_7_monitoring_memory.md), reviewed
  at commit 83d6ba17, reports summed working-set p95/max of
  234.2/236.0 MB on DuckDB and 152.1/155.6 MB on Postgres, with no OOM/restart.
  These decimal MB values are below the 350.0 to 450.0 MB estimate; the
  per-service table is in the monitoring decision and linked evidence.
  Martin approved this best-effort run with other stacks on 10 November 2026.
  Host pressure includes other stacks on the machine, an upper bound on
  pressure attributable to the fixture; service figures use only its six
  cgroups. Shared-host swap grew, so both safe_headroom flags are false.
  The host had about 12.5 GB; the 8 GB envelope remains unproven until a run
  on the real VM. Fixture cgroups do not add runtime collection.
- The measurement-only HTTP observer joins the per-run fixture's monitoring
  network and can reach the fixture API at `stack/monitoring/measure_memory.py:474`
  as of 83d6ba17. This accepted test-only residual uses a fixture unique to the
  run with throwaway development passwords and has no path to a deployed stack.
  A SIGKILL mid-run leaves the observer running locally until it is cleaned up.
- Only main.ts selects the monitoring client origin at startup. The ops runtime
  receives that client and cannot select an origin for a request.
- VictoriaMetrics requires Basic authentication for imports, queries, targets
  and authenticated target responses. Health remains public. Its separate
  admin key is held only by VictoriaMetrics; no stack client uses admin paths
  or receives that key. The hourly and daily series limits are 10,000 and 20,000.
  Excess new series are logged and dropped, even when an import returns 204;
  admitted series continue landing. These limits do not bound write rate or
  size for existing series.
- The API, jobs worker, vmalert and VictoriaMetrics hold VICTORIAMETRICS_PASSWORD.
  Before api or jobs starts, the shared entrypoint checks the provider-loaded
  value and refuses the public configuration placeholder with
  `monitoring.password_placeholder`. This holds for env, sops and Infisical,
  including an omitted optional name that retains the inherited placeholder.
  The VM guide's explicit host mappings provide a second layer. Missing or real
  credentials keep their existing behavior; no credential value enters the refusal.
  Project job modules execute inside the worker and see it in os.environ; they
  are trusted project code that holds every build-worker secret. The shared
  password permits reads, exports and writes: a measured export returned 2,246
  series, and /target_response returned the API's bearer-only metrics, including
  service account names and expiry times. Forging up and
  gatus_results_endpoint_success every 2 seconds hid a real API outage for
  351 seconds; both alerts delivered 176 seconds after forging stopped. A forged
  job_exit_code delivered metrics_book_job_exit_failed. Before the series limits,
  a 220,000-series push killed VictoriaMetrics with exit 137. The password cannot
  delete history or use the separately keyed admin endpoints. A run_step child
  gets a scrubbed environment. The runner is non-dumpable, so a step child
  cannot read /proc/<ppid>/environ. The uid boundary also closes the crontab,
  PTRACE_SEIZE, provider-file and signal doors against step children.
- Jobs and Gatus hold GATUS_TOKEN, which can forge a jobs_chain success
  (measured HTTP 200) but cannot update api_health (HTTP 404).
- A monitor on `monitoring` can silence Alertmanager and use postgres_exporter's
  unauthenticated `/probe` route to test passwords and open ports on `app`.
  The pinned exporter cannot disable that route. The API can also silence
  Alertmanager while it stays on `monitoring`, so a compromised API can hide
  its own alerts. Jobs has no route to those services.
- Alertmanager removes receiver secrets from its process environment before
  exec, but they remain in Docker's container config. Anyone with host Docker
  access can read them with docker inspect, and any process started with
  docker exec inherits them. Its receiver secret remains a file on private
  tmpfs while it runs, an exception to rule 12 recorded in the monitoring
  decision. Its image-declared `/alertmanager` volume is replaced with tmpfs.
- VictoriaMetrics, vmalert and Alertmanager are not scrape targets. If one
  dies, nothing inside the stack alerts on it. The outside check covers only
  the VM's own death.
- Project host collector code, systemd units, store helper and Alertmanager
  entrypoint must match the installed wheel bytes and git file modes; special
  permission bits are refused. Checks reject equal-byte symlinks and edited files. The host unit has `Group=docker`, which
  is root-equivalent. `mb host-metrics install` puts the collector and proof
  scripts in `/opt/metrics-book/host-metrics` and units in `/etc/systemd/system`.
  A project can no longer replace the host-executed collector, its imports or
  unit directives through an edited checkout. Textfiles live under
  `/var/lib/metrics-book/textfiles/<compose-project>`, with root-owned parents
  and a monitor-owned leaf mounted read-only by node_exporter. Compose reads
  `MB_TEXTFILES_PATH` from the deploying environment; no deploy-time check
  validates that value. The Docker-authorized operator must inspect the actual
  mount and confirm the collector metric. The installing
  mb, interpreter and tools must also be root-owned: invoking a user-owned mb
  with sudo has executed its Python before any source check runs. The install
  does not recursively check the base interpreter's library tree.
  Real ownership, systemd directives, socket access, the actual exporter mount,
  removal and MemoryMax remain unproved until Martin runs "Check on the real VM"
  in `docs/decisions/monitoring.md` and retains
  `docs/decisions/evidence/host_unit_linux.md`. CPU/cache accounting needs the
  installed `prove_host_usage.py`; parser tests alone do not prove it.
- Host inventory includes fixed Docker health fields as
  `metrics_book_container_healthy`, through the existing monitoring allowlist.
  Doctor requires api, postgres, anfra, cerbos and jobs and fails any unhealthy
  listed service. Missing, failed or older-than-120-second evidence cannot pass
  as measured health. A running service without a health check counts as healthy;
  this observes Docker state, not application correctness. The jobs worker also
  holds `VICTORIAMETRICS_PASSWORD` and can forge samples. Minimum aggregation
  biases conflicting observations towards unhealthy but cannot authenticate
  their source.
- Public monitoring settings live in an optional `stack.yml` block. Tracked
  `runtime/` files are rendered deterministically from that block and the
  project's budgets by `mb fmt`; shell settings cannot change their bytes.
  Checks select nested projects, deleted files and missing runtime directories.
  They call the installed renderer directly and never execute a renderer script
  selected from project files. The asset producer is pinned to the installed
  package's source checkout and runs only there. Repair commands use isolated
  Python. All Python check and formatter tools use isolated mode, so planted
  project modules cannot replace their imports. The host-file and monitoring
  configuration checks are required and cannot be disabled with checks.off.
  Automatic dev core discovery trusts only the running package's source root;
  choosing another checkout requires explicit --core. Formatters exclude symlinks
  in both normal and dry-run modes. Rules and runtime files stage together and
  roll back together on replacement failure.
  Infisical email launches require alert_email_smarthost to match the independent
  MB_ALERT_SMARTHOST host literal before authentication. Neither value is printed.
  Env and sops rely on review: changing alert_email_smarthost sends the SMTP
  password to the chosen host; those paths do not check MB_ALERT_SMARTHOST.
  traefik_metrics_url accepts only `traefik`, `dokploy-traefik`, `coolify-proxy`
  and `host.docker.internal`, and sends no credential. A Linux host mapping for
  the last name is operator-supplied and exposes host ports over HTTP.
  Slack and webhook receivers require HTTPS, except `host.docker.internal`,
  refuse local suffixes and literal IP addresses, and disable redirects.
  A public DNS name resolving to an internal address is still outside that
  check: URLs are operator-controlled secrets and neither the renderer nor the
  Alertmanager entrypoint resolves them. This guards configuration mistakes,
  not hostile operator DNS or SSRF.
  Render and check lstat all monitoring paths and refuse symlinks, special files
  and destinations outside the project before reading or replacing them.
  Wheel builds reject unlisted monitoring assets and every symlink themselves.
- Development validates the dev administrator declaration before baseline
  startup and uses real API issuance and Cerbos for bootstrap. Profile metadata
  stores only the profile selection. The private monitoring env file and optional
  git-ignored receiver.env are passed for Compose interpolation only when
  monitoring is selected. Explicit mappings give MONITORING_API_KEY only to
  VictoriaMetrics, GATUS_TOKEN only to jobs and Gatus, and receiver credentials
  only to Alertmanager. Neither api nor jobs loads receiver.env. The receiver
  file must be an owner-held, single-link regular mode-0600 file below real,
  owner-controlled directories. It accepts only the three receiver credential
  names, preventing overrides of monitoring.env. Every open_stack call checks
  existing env files before bootstrap writes; every real Compose invocation
  checks all selected --env-file paths again, including down, logs and ps.
  The shared checker opens with O_NOFOLLOW and O_NONBLOCK. It refuses a symlink
  at the final path component and non-regular files. A symlinked parent directory
  still passes this check; receiver.env has the stricter directory checks above.
  The jobs-only report_preview.env receives the same file and line checks.
  Each line must be blank, a comment or NAME=value in UTF-8, with leading
  whitespace and an optional export prefix accepted. Compose 5.5.1 accepts bare
  names, digit-leading names and invalid UTF-8 values, so these checks remain.
  Multi-line values are refused: a value's opening quote must close on that line.
  A closed quoted value may be followed only by whitespace or a comment.
  Otherwise Compose accepts another assignment on that line, bypassing the
  name refusal. Values containing $ must be single-quoted: unquoted and
  double-quoted values can print variable names in warnings after a successful
  preflight. Equals signs and hashes remain valid in values. Only .env.local
  refuses ALERT_* and REPORT_PREVIEW_PRIVATE_JWK, after stripping export,
  because api and jobs load this file. Refusals report the file and line number,
  never file text. A person must remove a bad entry from .env.local before down
  works; the suggestion names receiver.env and preview provisioning as the
  destinations. Down works after repairing the file on an already running stack.
  Up checks this file before builds or baseline startup too.
  Stack.compose supplies the executor with the checked paths and config --quiet
  command explicitly. The executor refuses a bare docker compose argv without
  that metadata. Before each real Compose command, it captures the preflight
  with the same project, files, profiles, env files and environment.
  Unterminated quotes and required-variable errors can quote env values.
  Both preflight streams are withheld. Model errors can interpolate values too,
  so a preflight failure reports its exit status and a local diagnostic command
  with the non-secret image, port, network and profile environment assignments.
  It names monitoring.alert_receiver for local entry without printing its value.
  The proposed no-interpolate and no-env-resolution diagnostic pass still reads
  the implicit .env file on Compose 5.5.1 and can quote its contents. Its stderr
  cannot safely be returned. After success, run streams normally. Failed Compose
  capture returns only its exit code and a suggestion to read mb dev logs.
  Chain requests retain captured stdout for their request ID; their failure
  stderr is withheld, with a suggestion that a person rerun the request locally.
  Other children, including Git and builds, retain diagnostics and progress.
  This guards parsing, not every runtime diagnostic. Measured on Compose 5.5.1,
  a nonexistent bind source interpolated from BACKUP_PATH passes config --quiet
  and up quotes the path in stderr. Process environment beats env files for
  MB_*_IMAGE, so streaming exposure needs a value misplaced in a path variable
  such as BACKUP_PATH. An invalid MB_API_BIND fails preflight with the value
  quoted, so that output is withheld.
  A local writer can replace a file between preflight and the real command.
  Runtime streaming and this replacement race remain limits. Both host
  subprocess paths filter inherited monitor and receiver credentials. Down and
  logs omit absent monitoring env files. All public monitoring setting refusals
  report length rather than potentially misplaced credentials.
- Postgres disables pg_stat_statements utility tracking before its first-start
  role creation. A fresh native first start records zero statements matching
  password; the previous preload settings recorded eleven. Utility statements
  are excluded from new view entries and persisted statistics. Existing
  installations must reset old statistics and rotate affected role passwords;
  changing the tracking setting does not erase previously captured statements.
- Nightly app backups stream PostgreSQL 18.7 custom archives directly into
  age 1.3.2. `backup_reader` can read only `metrics_book`. A read-only repeatable
  read transaction holds an exported snapshot until the dump completes, so
  migration evidence and sentinel counts describe that same archive.
  `query_execution` and all three `query_result*` tables have no data in the
  dump. Stored results are not retained for a backup's lifetime. Session,
  verification, OAuth access/refresh token, device-code, issuer `jwks` and
  `report_preview` data are also excluded, and so are `password_credential` and
  `password_link`: a restore brings back no old password and no link, and
  password people need a new link. Credential-free `account` rows keep
  provider subjects linked to their original users; a database CHECK prohibits
  account passwords and access, refresh and ID tokens. Everyone signs in again after recovery.
  Startup creates a fresh issuer key. App grants and SECURITY DEFINER revocations
  survive a full restore; sandbox restores alone omit privileges.
- Retention clears all detail payloads from `ops_explain` steps older than
  30 days, in batches of at most 1,000, keeping the rows and measurements.
  Plans can contain filter literals. A backup can hold a plan until that
  backup expires, including time beyond the plan's live 30-day retention.
  Current query-explain queue args hold only target and API-selected dataset,
  never SQL. Legacy closed rows bypass the args check and can retain SQL literals of any size until deleted.
  `run_step.log_tail` and `run.error` survive retention and enter the dump.
- Phase 7 writes only local encrypted backups to `BACKUP_URI`, in a jobs-owned
  mode-0700 directory owned by uid 1001 with mode-0600 members. Project steps
  cannot read, plant, replace or delete backups, including planting an archive
  for restore to decrypt. Trusted in-process jobs can still forge a pair with
  only the public recipient. Age proves integrity, not a sender. The sidecar's
  checksum detects corruption, not authenticity. Future timestamps are refused
  by lookup and expiry and counted in backup results; plausible forged past
  timestamps remain possible. Pair authenticity cannot be proven. Operators
  compare separately retained deployment records, monitoring history and known
  business totals where available; the archive cannot supply that evidence. A final atomic
  completion marker publishes the bounded ciphertext and metadata pair.
  Failed encryption publishes nothing. The pipeline caps files at 2 GiB and
  wall time at 600 seconds, measures children and kills their process groups.
  Each child receives an explicit environment without provider, source or
  restore credentials. Same-uid step peers can still read each other's scoped
  credentials while alive together. Maintenance children use uid 1001 with no
  capabilities and run only installed core tools; age opens the worker's private
  staged path as that same uid. Restore runs no project code, so it remains a
  single uid 1001 with no capabilities and a read-only backup mount. Passwords reach
  pg_dump only through libpq variables and never argv.
- After a successful backup, bounded expiry removes regular recognized
  artifacts older than 30 days, including crash leftovers and corrupt pairs.
  Expiry hashes newest first, protecting the first seven proven valid, nonfuture
  pairs, plus pairs sharing the boundary second because UUIDs cannot order
  subsecond creations. A plausible forged pair can occupy a protected slot; age proves no sender.
  With backups stopped, seven forged pairs can cause expiry to delete every
  stale real archive. Trusted uid 1001 code could already delete those archives
  directly; uid 1000 steps cannot. Fresh archives retain the 30-day cutoff.
  Missing backups and failed cleanup do not guarantee a 30-day maximum retention.
  Older regular artifacts expire by the name's UTC time, without rehashing every
  archive. Results count corruption, deletions, future/unsafe refusals, unchecked
  ids and deferred work. Read errors are unchecked, never proof of corruption.
  A bound or read error fails the job visibly so recorded-failure alerts can fire.
  Backup and retention overrides must run at least daily: `mb check` refuses
  slower overrides or waits above 86400 seconds with structured refusals,
  while the runner reports the same refusal and preserves the daily default without blocking unrelated work.
  Trace retention deletes through `jobs_rw`. The monthly `restore_test` worker
  runs in `restore`, on `data` and `restore_sandbox`, with read-only mounts of the
  backups bind and the sandbox's volume, and no build, marts or anfra configuration
  volumes. It reports ready only after the API migration creates `job_request`,
  so the first start cannot race the restore queue's schema. This changes
  startup readiness, not the worker's authority. On `data` it holds its queue
  login and nothing else. It runs only the core job, with no
  project imports, scheduler, catalog enqueue or request socket. Jobs excludes
  restore requests in its database claim; restore excludes every other job.
  `mb ops restore-test latest` is the Phase 7 remote CLI entry to that queue.
  Only restore holds `BACKUP_AGE_IDENTITY`, `RESTORE_DATABASE_URL` and
  `RESTORE_ADMIN_DATABASE_URL`. Both URLs reach the sandbox server alone. The second
  is its superuser in its postgres database, which holds no archive code, and the
  worker sends it only the query that ends restore_owner's sessions. With Infisical,
  `mb secrets start --container restore` checks and injects one `/restore` snapshot.
  Other providers use reviewed operator startup. Compose explicitly passes only restore's four declared names
  to that service. Restore holds no provider identity or age key file and has no
  egress. Under sops its folder is encrypted to the host operator alone. A person
  with host access can see the backup identity through Docker's environment.
  The worker is non-dumpable, so its children cannot read that environment through
  procfs. It reads validated project format data for
  context, schedule wait limits and redaction names, never project job code.
  The jobs_rw queue login is `RESTORE_REQUEST_DATABASE_URL`, held by the parent
  only. Archive helpers receive dedicated minimal environments and only sandbox
  libpq credentials. Age alone inherits anonymous identity and ciphertext file
  descriptors. No plaintext dump or persistent backup identity file is written.
  A minimal isolated Python producer bounds actual ciphertext input to 2 GiB
  and checks its hash even if the shared file grows. The helper drains archive
  bytes after a TOC consumer exits so age must verify its final tag.
  A bounded TOC selects reviewed labels for app relations, sequences, indexes and
  constraints. Labels do not authenticate their SQL bodies. A forged archive
  can execute arbitrary SQL as restore_owner, including procedural code and
  changes to ownership, settings and grants within that role's authority.
  Core installs only the reviewed ops CHECK predicate before restoring tables.
  Role/database ownership, memberships and isolation are
  checked before decryption; restored bytes never receive live credentials.
  Worker startup terminates abandoned restore_owner client sessions and refuses
  another role's session. Under the build lock, cleanup does the same and drops
  the login's objects. Neither terminates another role's session. Both session
  checks use nonnull usesysid because backend_type is hidden for other roles;
  autovacuum has no usesysid. A worker killed midway leaves restored tables for
  the next locked cleanup and needs no reset. Cleanup refuses user-created catalog
  objects regardless of owner, every large object remaining after DROP OWNED,
  including caller-selected low OIDs, and every temporary namespace. Only
  initializer-owned vector and pg_stat_statements extensions, their members and
  internal types are exempt. It also refuses persistent role or database settings,
  extra database grants, shared dependencies, extra schemas or a changed public
  owner or ACL. Catalog
  queries use a fixed search path, and a fresh login detects a changed password.
  The NOLOGIN restore_admin owns the database and public through
  pg_database_owner. The restore_owner login owns restored objects only. Its sole
  membership is the NOLOGIN restore_sandbox_access group with INHERIT TRUE,
  SET FALSE and ADMIN FALSE. The group holds CONNECT and TEMP on the
  sandbox and CREATE on public and pre-created drizzle; these grants survive DROP OWNED. The login
  cannot transfer ownership to pg_database_owner, alter database settings,
  comment on the database or public schema, or import catalog statistics.
  The database and public ACLs must exactly match this initializer baseline.
  Vector and pg_stat_statements remain initializer-owned. Restore passes
  --no-owner, --no-privileges and --no-comments. A moved role boundary, a setting,
  another role's session or a sandbox that is down at startup leaves the worker
  up and unhealthy with fixed guidance and no queue claim, retrying until its checks
  pass. Other residue fails the next run before decryption.
  A GRANT the login has no right to make still rewrites its row. That turns a NULL
  proacl, typacl or lanacl into its explicit default, one readable bit per object:
  3,465 functions, 631 types and two languages on Postgres 18.6. Cleanup refuses
  those rows and every pg_temp_N namespace. Stock holds neither and no honest
  restore makes either.
  Five things survive cleanup, measured on 18.6 with inert objects. They cannot be
  refused: honest work changes them too, or there is no baseline to compare with.
  Autovacuum is off on the sandbox, so autoanalyze no longer copies catalog comments
  into pg_statistic, and the login's own ANALYZE of a catalog is refused.
  Row versions hold numbers. A GRANT with no effect gives 190 catalog relation rows
  and three schema rows a new xmin, which the login can read. Query text is in
  pg_stat_statements: comments and identifiers, kept across restarts, up to 5,000
  entries. Only the sandbox's admin can read it, as untrusted text; the login is
  refused and monitoring has no grant. Counters hold numbers shared with the whole
  sandbox server: pg_stat_database, pg_stat_all_tables, the OID and transaction
  counters and the WAL position. So a forged archive can pass a message to a later
  forged archive. Its author already holds the recipient, so this adds no reach.
  The last two reach only people. WAL holds chosen bytes until its segments are
  recycled: pg_logical_emit_message is open to the login, which cannot read WAL
  back. WAL also holds every restored row, as it does every live row. The sandbox's
  log holds chosen text and raw bytes, one line per RAISE WARNING, which a person with
  host access reads as untrusted text. Docker keeps three files of 10 MiB of it.
  Migration hash, required tables and sentinel counts
  must match. Sync metadata stays with its audit references and quota history;
  its UUIDs require the consumer role and are not standalone credentials.
  Offline live recovery requires grant and verification expiry before traffic.
  The sandbox deliberately omits grants; real app-role recovery
  checks remain part of the offline full recovery procedure. The security test
  also restores into a fresh throwaway server, compares the complete grant matrix
  and executes real queries as every app role. `docs/operations/backup-offsite.md`
  supplies an hourly host rclone timer that copies ciphertext and companions
  with `--immutable`. Its dedicated account holds no age identity or Docker
  group, and only a bucket-scoped credential without deletes. Provider versioning
  and locked retention protect against overwrites outside that command.
  `CAP_DAC_READ_SEARCH` permits reading the 0700/0600 backup files. A temporary
  root filesystem and explicit read-only binds expose only the backups, binary,
  config, TLS certificates and DNS file; file-handle syscalls are blocked. The
  age identity is never bound into the service. Its capability, restricted
  filesystem and storage access remain unproved
  until Martin completes "NOT PROVEN: check on the installing Linux host";
  "Check freshness and restore a remote copy" proves recovery separately.
  Offline AUTH_SECRET rotation and revoking and reissuing all
  service account keys and consents, plus rotating client secrets, are required
  before restoring access. AUTH_SECRET rotation does not kill plain SHA-256 API
  key digests or public-key client credentials:
  `docs/operations/backup-restore.md`.
  Jobs writes both the archive and sidecar. A forged archive with no persistent
  changes can still report restore_verified; that evidence is only as trustworthy
  as jobs. Restore holds a full jobs_rw login for its queue. A memory-safety bug
  in pg_restore could reach it, so a dedicated queue role remains follow-up work.
  The archive boundary sits at the sandbox server. Someone who can only write the
  backup store can forge an archive, because the age recipient is public, and
  reaches a capped, isolated Postgres and nothing else: `restore_sandbox`, with
  384 MiB, 0.5 CPU and 64 processes, on an internal network shared with restore
  alone, measured from inside the sandbox to have no route to live Postgres. Live
  Postgres has no sandbox database or role. A test proves the four attacks measured
  on the old shared server now end there, with live Postgres's start time and an
  api_rw session unchanged, the build lock released and the next honest run passing:
  `SET work_mem='16GB'` kills a sandbox backend and restarts that server alone. A
  temp file stops at temp_file_limit, 64 MiB per session. A forced row-security
  policy that sets statement_timeout to 0, or a statement that traps query_canceled,
  meets a 10-second client-side deadline on the worker's own statements and a
  600-second job deadline, which alone covers pg_restore's statements, then a fresh
  admin login's pg_terminate_backend, which it cannot trap. An archive
  that kills the worker's connection meets a fresh login for cleanup.
  Autovacuum is off, so no superuser session runs an archive's index function and no
  slot is held after a run. Database CREATE is revoked, so the archive cannot run a
  trusted extension's script as the bootstrap superuser. restore_owner has three
  connections of eight, and three are reserved for the admin. A refused database is
  dropped or its volume removed, after saving evidence, and never kept online, so no
  superuser walks into it.
  What the archive answers is untrusted, because a poisoned sandbox can lie.
  schema_version crosses from the archive into ops evidence: it must be 64 lowercase
  hexadecimal characters in the sidecar and in the restored row, and row text that
  fails is never echoed into run_step. Sentinel answers must name the three known
  tables with safe integers. Result sizes are bounded by query, and a server that
  lies about those bounds meets the worker's 320 MiB cap and the same deadlines.
  Residual, with the numbers. A forged archive that leaves no persistent change can
  still report restore_verified. It can spend 0.5 CPU and the 384 MiB for up to 600
  seconds per run and crash the sandbox as often as it runs. The sandbox's volume
  shares a disk with live Postgres and has no quota: the worker samples free space
  once a second and stops 1 GiB above a 2 GiB floor. A real filling archive wrote at
  344 to 596 MB/s under the 0.5 CPU cap and went at most 459 MB past the stop line in
  twelve runs, leaving 615 MB above the floor. Other writers on the VM spend the same
  margin, and a faster disk or CPU changes the rate. A worker killed outright stops
  sampling until its restart policy brings it back. Each pass of its startup then
  ends the archive's sessions through the admin login, first, so a moved role
  boundary cannot stop that. The restart's own delay spends the same margin, and a
  test measured the session ended 0.75 s after the restart; a sandbox crash can
  leave orphaned relation files, which count against
  the 8 GiB data ceiling until a reset. The sandbox's data sits on that volume in the
  clear, readable by the worker's group, until the next cleanup.
  A compromised pg_restore can read age's memory, and so the backup identity, where
  the kernel allows same-uid ptrace, and can reach `data` from the worker's network
  namespace. Yama mode 1 restricts unrelated unprivileged same-uid ptrace, but
  root and `CAP_SYS_PTRACE` can bypass it. LinuxKit has no Yama, so this remains
  unproved until Martin runs the installed `prove_host_unit.py` and records
  `docs/decisions/evidence/host_unit_linux.md`, before enabling off-VM backups.
  Jobs uses uid 1001 and private backup ownership;
  the sops entrypoint filters provider keys.
- vmalert alerts on spikes of denied requests, a new service-account key,
  an admin action, sign-in failures above a threshold and a credential near
  expiry. One check from outside the VM catches the VM's own death.
  These counter alerts are advisory: a process reset inside the observation
  window can under-count. They do not replace the durable audit log.
- Native Alertmanager redacts tested Slack and webhook URL failures, but a
  receiver error body that echoes its own path can expose a secret in logs.
  Webhooks must be controlled endpoints that do not echo paths. Nonnumeric
  receiver ports are refused before native parsing. The measured cases and
  the condition that invalidates this acceptance are in
  [the monitoring decision](../decisions/monitoring.md).

Tests: compose's hardening (non-root, read-only roots, dropped
capabilities, no Docker socket, digests).

Native monitoring and restore use `mb secrets start --container` with Infisical.
Each launch authenticates on the host and exports its selected folder once.
The launcher checks that snapshot and passes the same declared names to Compose.
It never nests provider runs or lists names with the ambient identity first.
A core-owned model selects only that service, preserving its explicit environment
mappings, hardening, networks and data volumes, without starting dependencies.
The launcher reads .metrics_book/stack/monitoring/runtime once and validates
those bytes, file names and modes against the installed core renderer.
For email, the smarthost in those validated bytes must exactly match the literal
MB_ALERT_SMARTHOST outside the project. Missing, empty or different settings refuse
before authentication without printing either value. Never derive it from the checkout.
Before authentication, a networkless helper writes those bytes to a content
addressed Docker volume, or verifies an existing volume in full.
Each service receives only its declared runtime files, mounted read only at /config,
including after restart. A service label includes the digest so a new snapshot
changes its Compose configuration. Postgres exporter has no runtime mount.
Only local Docker volumes without driver options are accepted. The helper has
no network, a read only root, dropped capabilities and CPU, memory and PID limits.
Initialization uses root only to populate the new root owned volume. The helper
verifies root ownership of every file and root ownership and mode 0755 of the volume root.
Verification uses uid 65534 on a read only mount. Both helpers exit before authentication.
Checkout edits and swaps after the read cannot change the running bytes.
Infisical deployment instructions never recreate these monitors through project Compose up.
The operator runs mb secrets check --runtime after deployment; it reads native
monitor mount, label and volume-driver metadata, without provider calls. It requires
exactly one container for each of the five native monitors under stack.yml's project
name, refusing a different COMPOSE_PROJECT_NAME or a missing or duplicate monitor.
Runtime mounts must be read-only volumes with hash-shaped names matching the service
label, using local storage without options. Binds, missing mounts and overlays refuse.
This checks mount shape only. It does not read or hash volume contents, compare them
with the checkout, or attest images, entrypoints, commands or running state. Stopped
containers are included. Byte validation belongs to the trusted launcher above. The metadata check detects
checkout binds on the four monitors with runtime mounts. It cannot identify Compose
recreation of postgres_exporter, which has no runtime mount. Monitoring changes
require relaunching each service through mb secrets start; old valid volume metadata
does not prove that updated configuration is live.
Docker administrators remain trusted and can construct matching metadata, replace
process configuration or modify volumes through their daemon authority.
After a successful start, only this project's selected service's older unused
runtime volumes are removed by exact name. Docker administrators remain trusted.
An interrupted initial write fails closed. The operator must inspect and remove
that exact unused partial volume before retrying. The refusal names it and gives
the exact docker volume rm command; Docker refuses removal while it is in use. A cleanup refusal after start
reports the service in changed because it is already running.
Neither a provider identity nor a token reaches Compose or the native process.
Project manifests cannot target native monitors or restore.
Env and sops native startup remains operator-owned; the installed core provides
no group provider wrapper.
Host loader and provider configuration names, including DOCKER__, COMPOSE__,
BUILDKIT__, BUILDX__, XDG__, INFISICAL__ and SOPS_*, are reserved for project
declarations. Core Compose interpolations, every service environment key and
all non-secret inputs read by core services are reserved for project declarations.
Only core.yml supplies core credentials. Project entries must have exactly
`used_by: [jobs]` and a name under `SOURCES__*`,
`DESTINATION__<warehouse>__CREDENTIALS__*` or `DBT_ENV_SECRET_*`, or a
`DESTINATION__<destination>__API_KEY|TOKEN` name a sync in `syncs.yml` declares
for a registered destination adapter;
`SOURCES__SAMPLE_ECOMMERCE__*` remains core-only.
The reserved names remain a second layer. Projects cannot configure another
consumer or influence process loading, DNS resolution or core service settings.
A project cannot replace API origins, process modes, proxy trust, authorization
or query destinations, project roots or provider selection through secrets.yml.
The launcher builds its own fixed command against the installed core Compose
file with --env-file /dev/null and an explicit project directory, so project
.env and compose files cannot choose the model. A native Infisical launch
identity reads only its selected folder and no others. Shared native
credentials are compared by digest in mb secrets check.
SOPS folder checks read plaintext names without decryption; entrypoints refuse
unexpected names before exec, retaining the existing transport scrubber.
The SOPS entrypoint accepts only LF and printable ASCII ciphertext, a column-0
sops: metadata line and plain names followed by a colon and space or line end.
Other YAML representations refuse before decryption, including indented whole
documents and alternate YAML line breaks. Images carry root-owned manifest
names for api, jobs, serve_init and anfra. Native monitors hold no names file
or provider tool. A real Infisical server was not tested.
The internal anfra and serve_init launch uses `mb secrets start --container`.
It signs in as that service's machine identity and exports one folder snapshot.
The shared scope check refuses undeclared keys before the snapshot reaches any
process environment. The launcher injects that same snapshot, without a second
provider read or infisical run. Neither identity nor token reaches Compose. The reader credentials persist in
Docker's container config: Docker administrators can inspect them, and docker
exec processes inherit them. These are reader-only credentials.
A core-owned model keeps the two internal services' hardening, networks and
volumes, removes dependency starts and adds explicit credential mappings.
Each native launch requires only its own credentials. Only PATH, HOME, Docker connection settings,
MB_ANFRA_IMAGE, MB_JOBS_IMAGE and LOG_LEVEL are accepted from the host.
Restore additionally accepts BACKUP_PATH, BACKUP_URI, RESTORE_DISK_FLOOR_BYTES,
RESTORE_DATA_CEILING_BYTES and RESTORE_TIMEOUT_SECONDS, and requires an explicit
BACKUP_PATH. Alertmanager additionally accepts ALERT_RECEIVER for drift checks.
Applied required names must be present and contain a nonwhitespace character. The initializer status
check runs without the folder snapshot. Launch provider parsing errors return fixed
refusals and CLI tracebacks never show locals.
serve_init runs attached and propagates its exit status. Before starting anfra,
the host checks that this project's serve_init exited 0 on MB_JOBS_IMAGE.
Before every host provider call, the project's Infisical domain must equal the independent
MB_INFISICAL_DOMAIN host setting. A missing or different host setting refuses
without a provider call; copying it from an unreviewed checkout defeats the check.
Every host provider CLI call uses an empty temporary directory so checkout Infisical
configuration cannot affect it.
Image builds apply the same comparison before embedding a domain in api and jobs.
Projects using another provider need no domain setting and keep their build behavior.
Project ID and environment are not independently bound on the host. Each machine
identity must be scoped in Infisical to its own folder in one environment only.
An identity permitted across projects or environments retains that wider reach.
The operator controls PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG,
DOCKER_TLS_VERIFY, DOCKER_CERT_PATH, the image variables and LOG_LEVEL.
PATH chooses the Docker executable. These inputs decide where
the secret goes, so the launcher trusts the operator to select that destination.
Project .env
and overrides cannot change the model. Real Compose tests with a fake provider
and throwaway containers check literal dollar values and preserve a running anfra
when serve_init runs again. Agent settings require approval, and
--dry-run reports the selected container and project without provider or Docker calls.
`mb secrets check` reports undeclared names only, with a structured refusal.
Native and internal Infisical launches have no name-check/injection window.
Names added after a separate `mb secrets check` are refused by the launch snapshot
check; names added after export cannot enter that launch. The exact Compose
host environment allowlist is asserted in security tests. Private provider failures,
including a missing executable or the 300-second deadline, return structured
refusals without provider output. A real Infisical server was not tested.

`mb secrets provision` prepares fresh-volume Postgres role passwords and
container-specific logins. Plaintext passwords go only to an external
mode-0600 host file or the selected provider; sops stores encrypted project
files. Under env, provisioning also creates a missing backup age pair: only
restore receives the identity; jobs receives its public recipient through the
names-only override. Complete pairs are kept; incomplete pairs are refused
before writes, and provisioning never replaces a pair held in this host file.
Using a different host file generates a new pair. Keygen
diagnostics are withheld. An existing host file is accepted only when it is a
caller-owned, single-link regular file that is not group- or world-writable and is outside
the project by device and inode. Existing provider values are kept, not
rotated. Under `env`, a names-only Compose override maps each service's own
names and also lives outside the project. Provisioning rewrites this generated
override on every run. Operator-added project and sign-in mappings belong in
the separate names-only `/etc/metrics-book/<project>.local.override.yml`,
loaded last; provisioning never rewrites it. Dokploy keeps both overrides in
persistent File Mounts under `../files/`, outside its disposable checkout.
The host file and generated override refuse placement inside the project and
final symlinks. The 11 bootstrap password names in `stack/compose.yml` reach
`postgres` alone. Client services receive only their own declared logins and
secrets, never the whole host file through a shared `env_file`.
Dokploy can replace a checkout without losing them. Results contain names and
paths only; partial provider failures report written paths for a rerun.
The operator controls this launch material, including the Compose override;
it is outside the project's governed files. Provisioning does not create the
env provider's restore age identity; a follow-up owns that gap. The
operator supplies it privately as `docs/operations/public-demo.md` describes.

### B11: an anonymous flood and the demo server

The demo runbook in `docs/operations/public-demo.md` keeps a separate sample-only
VM and fresh volumes, with no paid search or project source credentials.
It requires Cloudflare public TLS and a Traefik origin certificate with
Full (strict). Static assets may be cached; API, sign-in, HTML and cookie
responses must bypass the cache. Persistent Docker-aware firewall rules must
admit only Cloudflare's IPv4 and IPv6 ranges. Traefik must trust only those
forwarders; api must trust only its actual Traefik peer. These controls prevent
direct-origin bypass and preserve distinct client addresses for allowances.
The api keeps an idle database connection five minutes, so one anonymous burst
holds the connections it opened, at most each pool's maximum, for five minutes
after it ends rather than ten seconds; bursts less than five minutes apart keep
them open without a continuous flood. The connection budget in
`docs/decisions/postgres_connections.md` already covers every pool full.
These are unproved until Martin completes "Put the demo behind Dokploy and
Cloudflare": reboot and direct-origin refusal checks, plus two independent
networks proving one address's 429 leaves the other working. The runbook's
preview `mb sa keygen` enrollment path remains unproved. Go-live also requires
a passing 1,800-second local flood in
`docs/decisions/evidence/public_demo_flood.md`; the latest run failed.
No flood is run through Cloudflare. Agents hold no deployment write credential.

The public sample demo protects server capacity, while Cerbos and the audit
still decide and record data access. Anonymous requests allow 120 per minute
per address, queries 180, CSVs five; IPv6 shares a /64. The SPA's hashed build
files take from their own allowance instead, `ANONYMOUS_LIMITS.assets`, 1,200
per minute per address: a cold visit to a rich page loads 108 of them, which
spent the whole request allowance and refused the page's own `/report-frame`
with 429. 1,200 is ten cold visits. A flood of asset requests is still capped
per address and answers 429 `demo_rate_limited` past it; a request whose only
cookies are not the session cookie is charged like any anonymous one, and only
a request carrying the session cookie leaves admission to the asset route's own
session check, and a session cookie that does not verify is answered 401
without the file. Only a GET or HEAD of `/assets/<name>` takes from it, where the
name is one plain segment with a content hash and a type the build writes, and
holds no `..` (`isAssetRequest` in `spa/spa.ts`). Hono decodes the path with
`decodeURI`, which keeps reserved escapes such as `%2F` and `%23` encoded, and
`%` is not a plain character, so neither is ever an asset. A look-alike such as
`/assets/..app-12345678.js`, `/assets/x.js/extra` or `/api/v1/assets/...`,
screens, `/report-frame`, `/brand/*` and the API take from the request
allowance. Each `/api/v1/query`
call is also a request, so the request allowance (120) binds it first; MCP
batches and goals reads run many queries in one request and can reach 180.
Four data reads run at once, with 20 waiting for at most two seconds before
429 `demo_busy`. One address holds at most three of those four slots
(`slotsPerAddress`), so one address cannot keep all four busy, and the fourth
always frees for another address. The cap is set for that attack, not for
ordinary browsing: the web reads a page two at a time, so a page's two page
reads and one quick read start at once. An address at its share waits like any
other request, though a slot is free, and gets `demo_busy` when its two seconds
or the waiting room run out. A freed slot goes to the next waiter whose address
is below its share. A waiter at its share stays queued, and its own address's
next release reconsiders it. Several addresses can still fill every slot.
Cloudflare and the origin firewall bound that distributed case. Waiting
holds no data connection or engine slot. Four of those 20 waiting slots are
reserved for addresses with at most 20 requests in the last minute, checked
before and after body reading without consuming the count again. The last
minute is estimated from the address's current and previous one-minute
windows, each weighted by how much of it falls inside the last 60 seconds,
so a steady sender does not look quiet when its own window starts again.
The estimate assumes an ended window's requests were spread evenly, so a
sender that bunches its requests at the end of a window can look quiet early in
the next one, and an evicted counter starts with no history; this is no weaker
than the earlier fixed window. Each address may hold at most one quiet waiter,
served before general waiters wherever it joins the queue; while it waits, the
address cannot take a reserved slot. Priority waiters are ranked by their
current recent-request count, with equal scores retaining arrival order.
At a full queue, an eligible quieter arrival may replace only a strictly
busier priority waiter, choosing the newest among equally busy candidates.
Replacement settles the old request with the existing 429 `demo_busy` and
removes its timer and abort listener before adding the new waiter. The
before-body capacity check cannot displace work; admission rechecks after
the body and refuses an already-aborted replacement. Active requests and
general waiters cannot be displaced. General waiters retain arrival order,
and existing deadlines, capacities and authenticated bypass are unchanged.
The bounded queue is scanned without an address index; the slot share keeps one entry per address holding a slot, so at most four. The
fairness and cleanup cases live in `anonymous-limits_security_test.ts`.
A goals read runs its dataset queries on lanes (`anonymousLanes`): the
request's own slot, plus each slot its address may still take at that moment
under both caps and only while no request waits. A lane never waits for a
slot. It returns its slot when its last query settles, failures included. So
a goals read holds at most the address's three slots, for as long as its
slowest lane. An extra lane takes no more work once any request waits for
admission, so it frees its slot after its current query. Another request
from that address arriving meanwhile waits as at its share. Each lane keeps
the one-query rule, every query takes its token, and the query the
admission paid for is shared by all lanes. An anonymous read outside
admission runs one query at a time, and the goals and page read services are
the only callers of `anonymousLanes`. MCP `get_goals` uses the same service and so uses lanes
too: its first lane is the request's own context, so concurrent items of an
anonymous MCP batch still share that context's fanout refusal, and its extra
lanes stay under the address cap. The cases live in
`anonymous-lanes_security_test.ts`.
This is a mitigation candidate, not a passing flood proof. Many fresh
addresses with indistinguishable counts can still fill the reservation;
Cloudflare and the origin firewall must absorb that distributed traffic
at deployment, subject to the checks above. This also keeps anonymous catalog,
search and MCP traffic ahead of the Cerbos queue. Anonymous MCP batches have
at most four items so a batch cannot multiply admission without a bound.
Anonymous Present and Markdown can enter through POST `/api/v1/pages/<path>/export`.
The existing page view and export decisions and audit apply. Present resolves the
page and returns a receipt without querying the warehouse. The route refuses
anonymous PDF and PowerPoint before creating a job, and file status, download and
render credentials remain protected. Markdown omits private alert and record
blocks, record columns and CSV links. Both the export attempt and every Markdown
query spend the address query allowance. Anonymous MCP page exports share that
budget and may run one export at a time per MCP request. Anonymous MCP page
exports also use the minimum response send rate. The Markdown renderer executes
reads sequentially, allows 256 work units and 1 MiB of Markdown, and stops
starting work when its 15-second render deadline expires. The same deadline also
cancels an in-progress warehouse query. The REST endpoint holds at most four
anonymous Markdown render and response seats, releases them on response finish,
close or cancellation, and uses the existing minimum response send rate.
The route sweep and page export security tests cover the entry point, separate
query charging and refusal without jobs.

Requests without credentials share the address allowance, including health,
sign-in, auth metadata, device pages, gate refusals and unknown downloads.
An authentication result that falls back to anonymous also spends that
allowance, including MCP requests whose session cookie is ignored. Failed
credentials instead spend the failure counter, including verification 503s.
Health bypasses data admission and the disk guard so a flood cannot make
Docker withdraw a healthy API from signed-in people. Signed-in principals
bypass demo admission; a valid credential from a junk-sending address can
still be refused by the address failure counter. A session-cookie-only
401, including a screen's 302 to sign-in, expires that cookie on an open
instance so the browser can continue anonymously; the authentication
failure is still counted. Explicit bearer refusals do not clear sessions.

On an open instance, health reads the database snapshot from the same
five-second, non-overlapping timer as anfra. It makes no data-pool read per
request. Before the first completed sample, the snapshot is unhealthy; main
awaits that sample before listening. The first five seconds therefore use
that initial result. Later changes are observed on the next poll. A failed
database sample or one older than 15 seconds answers 503, with database.ok false so the Compose probe fails truthfully.
An open app without the snapshot callback also reports unhealthy without
a database read. A closed instance keeps its per-request database check.

Bodies are read before data admission under a separate 16-reader ceiling,
with two readers per address, including IPv6 /64 grouping.
Each body is at most 1 MiB. Allowing two copies during assembly budgets
32 MiB for readers; at most 24 admitted or waiting bodies add 24 MiB. This
leaves headroom inside the API's 512 MiB container. A full admission queue
refuses before reading. Slow bodies hold no data slot. Node bounds a stalled
body by the ten-second request timeout; its five-second headers timeout is
not a tighter body deadline. Eight addresses can still occupy all 16 readers.

On a demo, device-code issuance and OAuth client registration are refused.
Browser operator sign-in remains available. Credential-less /api/auth/*
requests share data admission before Better Auth reads the credential pool.
A verified session bypasses that admission on its auth routes. A new sign-in
can receive demo_busy while admission is full and retry when it recovers.
Better Auth stores operator OAuth state in its encrypted cookie on an open
instance, with no verification-row write; closed instances keep database
state. Unknown download links share
the four-slot gate before their credential-pool lookup and spend the address
failure counter even when that lookup is unavailable. Preview refusals,
including junk credentials, write anonymous audit rows under the existing
60-per-address and 300-global rolling-minute caps in bounded memory.

Anonymous queries have a five-second deadline through anfra, the existing page
bounds, and 1 MiB result and CSV bounds. Oversized results return
`demo_result_too_large` with measured bytes and a narrowing suggestion.
Their stored results expire after an hour and share 64 MiB, oldest removed
first. Result heap and TOAST tables use zero autovacuum threshold, scale
factor and cost delay. PostgreSQL wakes autovacuum every 15 seconds. Four anonymous CSV streams may run together; their
bounded bodies release database snapshots before streaming, and a slow
reader loses its stream after 30 seconds. Engine overload and deadline
failures answer 503 `demo_busy` with `Retry-After`. At the api's anfra
admission point every anonymous caller is one reader in the agent lane: they
share one turn among signed-in readers, and a waiter moves up a lane after
two seconds, so they can neither crowd out signed-in readers nor starve. The shared database query
bucket is bypassed only for an anonymous request inside verified per-address demo
admission; the generic limiter keeps its existing 60-read quota outside that scope.
A restricted daily function
prunes only anonymous audit and linked query evidence older than 24 hours,
including after anonymous access is closed. The audit ownership link survives
until its query evidence is also old enough. A 30-second filesystem sample refuses
anonymous data work below the fixed 15% free space limit or after a failed sample.
Samples with nonpositive blocks or a ratio outside zero through one refuse.
Only one sample runs at once. Failure invalidates the previous reading, results
older than that failure are ignored, and readings older than two intervals refuse.
Admission never waits for a hung sample. Expiry invalidates a reading once,
so requests overlapping a fresh sample cannot prevent recovery.
Production always samples `/`. Anonymous mode requires the API root filesystem
and protected database storage to share one disk. Railway's separate Postgres
volume is not covered by that sample, so anonymous mode must remain disabled
there unless the shared disk requirement is met or that volume gains its own guard.
Only loopback stacks in development or test mode may select another absolute
path through `ANONYMOUS_DISK_PATH`. Startup refuses all other overrides.
The end-to-end demo fixture runs in development mode and selects a private
tmpfs to isolate its tests from other stacks on the machine. A separate
production boot test refuses that override, then serves an anonymous request
with the default root sample.
Only API receives the non-secret `ALLOW_ANONYMOUS_ACCESS` flag. Daily pruning
continues after anonymous access is closed and does not depend on that flag or
`access/anonymous.yml`. The restricted function's EXECUTE grant belongs to
`jobs_rw`.
Daily pruning of rows older than 24 hours retains roughly 24 to 48 hours
between runs. At the measured 14.5 MB of audit and evidence per ten minutes,
the storage budget is about 2 to 4 GB, compared with about 15 GB at seven
days. These are measured-rate estimates, not a byte quota, and the rate was
measured at the earlier 60-query allowance; the owed flood run at 180
remeasures it.

The disk guard does not return allocated PostgreSQL files to the filesystem.
If it trips, anonymous queries remain refused until an operator expands the
VM disk and filesystem to restore more than 15% free space. The next
30-second sample then admits queries again. Retention alone is not recovery.

Each address gets 120 anonymous requests and 120 failed credential attempts per minute.
Successful verification refunds its attempt. Many addresses can still fill the credential
pool; Cloudflare and the origin firewall must absorb this at deployment.
An address that sends 120 failed credential attempts in a minute also locks out genuine keys for the rest of that minute, so a shared address such as a NAT can lose its service accounts for up to a minute.

Credential shape and signature failures start no database read. An unknown
well-shaped key can use only the existing credential pool: ten connections,
20 waiting, a two-second acquisition deadline, and the existing statement
deadlines. After 600 credential failures per minute an address is refused in
memory before another read. All demo counters share 10,000 entries, evicting
the oldest first. Closed instances retain their existing counters. Public
signing keys refresh outside request handling. Search has no paid embedder.
Anonymous shells allow public caching for 60 seconds and hashed assets for
one year with `immutable`, without setting cookies. Closed-instance caching
is unchanged. Docker rotates every service's log; request lines contain only bounded server
route patterns and request ids. API metric labels contain no client addresses,
paths, queries or other client-selected values.

Residuals: a bad client behind a shared address can temporarily block valid
credentials from that address. Address churn can evict counters, and an API
restart resets these process-local controls. A five-second HTTP cancellation
does not prove that every possible anfra plan has stopped inside DuckDB.
Completed query traffic uses well-formed routes and JSON; separate slow
clients stall incomplete bodies. REST query recognition and its per-request
credit remain; completed malformed queries are outside this measurement. The measured query shapes and shared-host rate are evidence,
not an upper bound on a real attack. Cloudflare must absorb volumetric bandwidth and
connection attacks, cache static assets, and keep the origin behind its
firewall allowlist. Deploying those controls waits for Martin. Evidence:
`docs/decisions/evidence/public_demo_flood.md`.

The revised 30-minute flood failed the storage plateau: app database growth
was 493,166,592 bytes overall and 48,603,136 bytes in the final ten minutes.
Result tables still grew by 33,865,728 bytes in that window. The local proxy
also exhausted source ports, and a clean credential received one API 503.
The evidence records these failures. Anonymous results remain in PostgreSQL;
anonymous audit and evidence now retain 24 hours.
The next complete thirty-minute rerun also failed availability: clean keys
had seven read timeouts and one service 503, and signed-in queries had nine
read timeouts and one service 503. Docker-based sampling stalled alongside
them. Only three final-window samples survived, so the small fitted slope
is not an accepted plateau. Recovery failed before the old driver saved
its final API/proxy diagnostics. The evidence cannot distinguish shared VM
load from flood-induced dependency starvation; neither is claimed as a pass.
The driver now retains timestamped probe records and streamed diagnostics
before cleanup. Another full measurement is required; no limits or pools
were relaxed and the memory-only fallback remains unselected.

## Residual risks

What the controls above do not close, and why it is accepted for now:

Text redaction is a courtesy on text written in a reviewed commit, not an access
boundary. Cerbos and catalog visibility decide which data a viewer may read.
A viewer cannot inject this text at runtime. Reviewed text can still spell a
hidden key with look-alike letters, zero-width characters, a soft hyphen, `%6D`
or `&#109;`. It can also name one in an AQL string literal, as a function name
or as a named argument such as `key: 1`. These forms are not normalized or
redacted. Labels, keys inside longer words and dataset names beside redacted
metrics can survive. The words "another metric" can reveal that hidden content
was mentioned. Reviewers must assess prose; redaction does not promise to erase
every way of naming a hidden object.

| Risk                                                                                                                    | Why it remains                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | What limits it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| anfra's compiler and query runner are closed binaries                                                                   | they come from private repositories with no published licence; nobody here can audit, patch or rebuild them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | anfra sits on `query` with no route out, takes AQL only through the allowlist, and reads marts read-only. The `SemanticEngine` module keeps a swap to one directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A compromised api can forge audit rows                                                                                  | it holds `AUDIT_DATABASE_URL`, which must insert                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `audit_writer` can insert and nothing else: it cannot update, delete or read a row, and `api_rw` cannot write one. Forged rows add to the log and cannot hide what it already holds; each carries its request id and time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| B3: aborting a query's HTTP connection                                                                                  | Queries store up to 256 MiB; REST pages cap at 2 MiB read from the store, serialized (a page always returns one row), and MCP pages at 2 MiB serialized. An api-process counter charges 2x each final buffered page against a 16 MiB main pool, half per principal, plus a 2 MiB small pool capped at 256 KiB per principal. Temporary contention answers `answer_budget_full` with `Retry-After` and body `retry_after_seconds` for MCP; an answer alone over the share answers `answer_over_share` with a measured `limit`. REST uses HTTP 503 and 400 respectively. MCP uses HTTP 200 with an `isError` tool result for a single call or a JSON-RPC error per dropped batch id. Completed answers can be refused after anfra and the warehouse ran. | Reservations end on HTTP finish or close, including during the result audit. A disconnect's AbortError produces no response or server error log. An audit failure still reaches the normal error path with its cause logged. After a 5 s grace, sends require 256 KiB/s socket progress. HTTP/2 progress is connection-wide; paced tests cover production HTTP/1. In-process calls release at return. Closing HTTP may not cancel warehouse work.                                                                                                                                                                                                                                                                                 |
| B3: a decision row with no result row                                                                                   | the decision is written before anfra is called and the result after, so an api that dies in between, or cannot write the result, leaves the first alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | it means anfra may have run, and never that it did not; the answer was not returned, and the pair shares a `request_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| B3: a query whose answer is wide only inside the engine | an AQL string literal repeated on every row of a table (a 73,000-byte literal over about 21,000 rows) makes anfra's DuckDB worker build a result of more than 1.4 GB; the kernel kills the worker, anfra does not start it again and every query answers 503 until the container restarts. Any signed-in reader can write such a query | `admit` refuses a quoted run over 4096 bytes, all quoted runs of one query over 16 KiB, or any call to `lpad`, `rpad`, `repeat` or `space` in a `/core.query` (the text is read every way a reader could, comments skipped, so a quote mark in a comment hides neither a literal nor a call; the query's `input` is read the same way: every condition expression and every filter, sort and drill name, under one step budget, a filter's values being data) before anything leaves for anfra (`aql-literals.ts`, `engine-oversized.test.ts`); the anfra health check stops anfra after four failed checks in a row once it has answered, so its restart policy starts the worker again | the restart is the last resort and the refusal is what prevents it: a restart ends every reader's queries in flight and leaves anfra's compile cache cold, and a reader who finds a shape the refusal misses can repeat it and keep serving down, one restart a minute at best (an anfra that restarts itself, or builds a result in bounded memory, is the upstream fix); the check is a tripwire on the literal a caller writes, not a bound on every answer: a shorter literal on a larger table, a caller dimension built on another with `concat` (a 4 KiB constant widens fourfold a level), or a function the guards do not name that widens a row (`printf`, `format`), is bounded only by the answer caps and the query slots on the api's side and by the container's memory on anfra's; a check that hangs past its timeout is not counted and the Railway target has no health check, so neither self-heals; `docs/decisions/anfra.md`, "A sidecar that died" |
| B3: a decision reused inside one request | each HTTP request keeps the answer to each Cerbos question it asked (`access/decision-scope.ts`), so a page's queries on one dataset are decided by one check; questions a request asks in one turn of the event loop go to Cerbos in one check per principal | the question is the check's exact input: principal id, roles, attributes and kind, resource kind, id and attributes, and action; Cerbos loads policies once (`watchForChanges: false`) and the principal is resolved once per request, so the same question has the same answer; a policy condition on `now()` is read as of the first asking; an answer is kept at most 5 s; the check is copied when asked, so the key names exactly what Cerbos decided; a failed check is not kept and refuses every question sent with it; a check holds at most 50 resources and never one kind and id twice, so each answer is matched to its own question; `decision-scope_security_test.ts` also pins `watchForChanges: false` in every shipped Cerbos config; work no HTTP request started, the sync lane's check, `decide` and `hasAdminPermission` ask every time (`decision-scope_security_test.ts`, `docs/decisions/access.md`) |
| B3: a decision reused across requests | an answer the api got from Cerbos for the exact same question is taken by a later request for at most 10 s (`access/decision-scope.ts`, `createSharedDecisions`; one store per authorizer, size 4096, oldest out); the request's own memo and its one check per turn of the event loop come first | the question is the check's exact input, so roles, attributes and resource attributes resolved for this request are in the key and a revoked role is another question on the next request; Cerbos never reloads (`watchForChanges: false`) and compose restarts the api when Cerbos is recreated, both pinned by `decision-scope_security_test.ts`, so a replaced Cerbos on another orchestrator shows its policies within 10 s; an answer's age counts from when it was asked and a use never renews it; any failed check or mismatched answer empties the store, and an answer asked before the clearing is not kept after it; only a settled answer is kept, never a failed or pending one; a question over 4 KiB is not kept, so the store holds 16 MiB at most; `decide`, `hasAdminPermission` and the sync lane never read or write it; every request writes its audit rows for each decision it uses; the store is on only while every policy reads nothing but the question: `mb build` records what the project's policies read in the api image (`catalog/policy_reads.json`) and the api keeps no answer, with one warning per file, when a policy reads more, or the file is missing or unreadable (`access/policy-reads.ts`, `policy-reads_security_test.ts`, `policy_reads_security_test.py`); the record and Cerbos's policies come from one `mb build`, so a deploy that pairs an api image and a Cerbos image of different commits trusts the api's record against the other's policies (replace them together); a flood of distinct questions only evicts, it cannot make a wrong answer (`decision-scope_security_test.ts`, `docs/decisions/access.md`) |
| B3: a query's link row and decision row in one statement | a page, goal or other aggregate read links each query to itself with a `link_query` row, written with the query's decision row in one multi-row insert; the insert starts once the query is decided, runs while the query reads its masking and runs in force, and is committed before anfra is called | both rows or neither: an audit failure refuses the query with 503 before anfra, as before, and leaves no lone link row; rows, values and their order are those of two inserts, except that both share one `at`, and the link row is now written after the rate limit and Cerbos rather than before them (`audit-log_security_test.ts`); a query refused before its decision (an anonymous admission refusal) writes its link row alone; an impersonated read writes the two rows one by one through `impersonation_record`, as before, so its link row can stand alone when the second write fails, and anfra is still not called; every later row of the query, a refusal included, waits for the insert, so rows keep their order, and a failed insert refuses the query with 503 before anfra, also when another error stopped the query first (`audit-log_security_test.ts`, `goals_security_test.ts`, which also holds the insert open and proves anfra waits for it) |
| B3: a Postgres call that stalls                                                                                         | the audit write and the rate-limit count sit in the request's path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | server-side, a 5 s `statement_timeout` cancels the statement; client-side, a 6 s `query_timeout` gives up on a server that has stopped answering and cannot cancel. Either one refuses the request (503)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Better Auth is a young OAuth server                                                                                     | 27 advisories in 2026, three critical, all fixed; issues #11317 (refresh reuse) and #11318 open                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | pinned exact, advisories read on every bump, our own flow tests with the refresh-reuse test written first. The resource side trusts only the issuer, `aud` and scopes, so it can be replaced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| B1: a declared app's own site is compromised                                                                            | script on the app's origin, or its server, holds the person's token and refresh token for `/api/v1`, and can read what that person may read, minus the admin reads (audit log, People, usage report) and the stack's operations, until the grant ends                                                                                                                                                                                                                                                                                                                                                                                                                                          | the token reads only and only `/api/v1`, and is refused the admin reads and the ops routes like a connector's, whatever the person's roles; it never carries the session cookie; the guide tells an app to keep the refresh token on its server or in memory, never in `localStorage`; the person or an admin ends the connection under Settings, the app's own sign-out ends it at the revocation endpoint, and removing the app from `access/apps.yml` ends every grant at the next deploy; a token with `profile` adds only the person's own `/me`, and the person's own lists and every personal write stay with their own browser session or the CLI; a reviewed pull request is the only way to declare an app or an origin |
| B1: password sign-in turned off leaves its sessions                                                                     | removing `password` from `sign_in.providers` hides the form and the link page only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | password people's sessions and OAuth grants last until they expire; the operator removes their assignments to end them at once (`docs/decisions/password_sign_in.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| B1: an office behind one address shares the per-client limit                                                            | Better Auth counts 5 sign-ins a minute per client address, and its refusals reach no audit row, being answered before the plugin runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | a sixth attempt in the minute waits a minute; the plugin's refusals, per-address counts included, are audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| B1: a set-password link is a bearer secret in a URL                                                                     | an admin hands it over outside the stack, and it sits in the query string, so a proxy log, browser history or a chat preview can hold it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 24 hours, single use, revoked by a newer link; the page spends nothing on GET, sends no referrer off-site and is not cached; the api logs route patterns only; using it ends every session, so a person who finds their link spent asks for a new one; it sets nothing once the person's password assignment is gone; a restore brings back no link and no password, so every password person needs a new one                                                                                                                                                                                                                                                                                                                     |
| B1: a guesser holds a password person's address                                                                         | five failures from any clients hold the address for every client without a known device, the right password included, doubling to 15 minutes and renewed while guessing goes on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the person's known devices (a browser that signed in with the address or set its password in the last 30 days) are counted alone, so guessers never hold them; a person held on a new device asks for a new link, and setting the password makes that device known; existing sessions are unaffected; on a shared browser, setting a password drops the cookie's entries for other addresses until their next sign-in                                                                                                                                                                                                                                                                                                             |
| B1: a stolen known-device cookie                                                                                        | the cookie is HttpOnly and on `/sign-in` alone, so taking it needs the browser or its profile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | it signs no one in; it adds the device's count at one address to the address's (5, then the backoff, from any networks), at most twice the guesses, and lets its holder slow that one device; it lapses after 30 days or when `AUTH_SECRET` changes; a new link gives the person a device the holder lacks                                                                                                                                                                                                                                                                                                                                                                                                                        |
| B1: scrypt costs memory and time per attempt                                                                            | each sign-in and each password set hashes with about 32 MiB, unknown addresses included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the per-client limit allows 5 a minute on each route; scrypt's cost barely grows with the input, whose length the 1 MiB body limit and the forms' 4096-character field limit bound; a new password is at most 128 characters, and sign-in hashes a longer one only to answer like a wrong one                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Row policies                                                                                                            | the pinned semantic server does not apply the person's attributes itself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | the API verifies protected queries against the declared field and assigned values before execution; unsupported query plans are refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| B2: `hidden_count` tells a caller that something hidden sits next to a node it can see                                  | an agent needs to know the lineage it sees is incomplete                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | a count, never a name, kind or dataset, and walks go through visible nodes only; by varying the start, direction, level and depth, a caller can learn how many hidden neighbours each visible node has and whether two of them share one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| B2: stored `search_text` can reveal upstream names through search matches                                               | summaries are built by jobs, not reauthorized per upstream name at read time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | template summaries name only `template:` nodes; project summaries walk only upstream nodes whose `datasets` cover the starting node's datasets, so everyone who sees the node may see its upstream names; regressions are in `stack/runner/tests/catalog/test_catalog_job.py`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| B2: catalog and report prose can mention hidden metrics                                                                 | redaction is a courtesy on reviewed text; Cerbos and catalog visibility govern data access                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | catalog, dataset-describe and report metadata share the scoped tokeniser. Report descriptions are redacted before answers are shortened. The residual prose forms and AQL exceptions described above remain, and "another metric" can reveal a hidden mention. Lineage additionally limits summaries to the first sentence or 240 characters                                                                                                                                                                                                                                                                                                                                                                                      |
| One VM                                                                                                                  | a root compromise of the host exposes everything on it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | hardened containers, keys mounted per container; the offsite host timer and its Linux installation checks are in `docs/operations/backup-offsite.md`, still awaiting Martin's run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B1: timing at the token endpoint tells a declared account name and a live kid from others                               | an assertion for a declared account with a live kid does more work (a key lookup, a signature check) than one for a name or a kid that does not exist, and a service account's name is not secret to its owner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | the bodies and statuses are identical; the endpoint is rate limited per address; a name or a kid alone gets no token without the private key, and names are read from git, not guessed secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| B1: a brand file is trusted as far as a reviewed commit                                                                 | the project's SVG and PNG are served as made; `mb build` checks size, type and the SVG allowlist, but a reviewer who merges a hostile logo has merged it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | the SVG is sandboxed by its own policy and shown through `<img>` only, so it cannot run script or read the session; a mark that misleads people is a review matter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| B1: a revoked key's token in flight                                                                                     | the request being served when a key is revoked finishes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the next request is refused; tokens last 10 minutes at most, and each is checked against its key on every request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B1: a held credential (`auth/credential-hold.ts`) | a person's verified session or token is used again without rereading its rows | used only while the `auth` change domain records no write since it was resolved, before the credential's own end and for at most 60 s; a session cookie only once its signature verifies, so a forged one costs no statement; every write that can revoke it is recorded in the writer's own transaction, so a revocation takes effect on the next request (`docs/decisions/auth.md`, "A held credential") |
| B1: a revoked connection's tokens within 5 s of the revoke                                                              | a token issued within `CLOCK_TOLERANCE_SECONDS` (5 s, plus the whole second its issue time rounds down to) of the revocation is refused, so a person who allows the same client again inside that window gets tokens that fail and allows once more; a database clock more than 5 s apart from the api's would leave a revoked token alive for the difference                                                                                                                                                                                                                                                                                                                                  | the limit is stated, one constant (`apps/api/src/auth/revocation.ts`), and tested on both sides of it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Owner deliberately opens their own data                                                                                 | a stock Dockerfile build argument, an anonymous-file mount, a compose volume override, a changed mb or a custom Dockerfile can bypass the check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | every route requires the explicit flag; the check guards mistakes, not the owner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Public demo exposes old warehouse rows                                                                                  | the file checks and template labels do not inspect warehouse contents; converting a real project in place can retain rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | deploy the demo with a fresh volume; the file check prevents mistakes and does not inspect rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| B1: a flood of anonymous requests refuses sign-ins and token requests with 503 while it lasts                           | every request of Better Auth's counted routes writes a count on the count pool, which a flood fills; anonymous preview refusals also use that count pool and reach the audit pool and table up to 60 rows per trusted address and 300 across all addresses per rolling minute; junk credentials are unverified and get the same bounds; the counts then wait out their deadline and are refused, and nobody is let through uncounted                                                                                                                                                                                                                                                           | the count pool is not the one that checks tokens, so a token already issued keeps working until the flood saturates the api process itself; each refused count costs one deadlined statement; no proxy rate limit is configured today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| B1: one person's browser session reads up to 240 pages a minute                                                         | a person clicking through pages with the next page prefetched must not be refused; each page read is capped at 40 queries and 40 alert queries before any runs, and every query is decided by Cerbos and audited, so a scripted session (its own cookie or a stolen one) can ask up to 19,200 queries a minute where the per-batch count allowed 2,400, and write two `audit_event` rows for each, cached answers included                                                                                                                                                                                                                                                                     | query admission shares the anfra lanes fairly between readers, so other people keep their share, but the session's interactive lane can delay agent and background work; anfra and the warehouse cap what runs at once; a goals read still pays by batch; the bucket is the person's own, so a session that hits it refuses only itself                                                                                                                                                                                                                                                                                                                                                                                           |
| B1: Better Auth's metadata and key set are served without a limit                                                       | `/.well-known/**` and `/jwks` are public documents that every client fetches, so they are not counted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `/jwks` writes nothing (the signing key exists before the api listens); each request is one read on the main pool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B1: every SPA asset request reads the session                                                                           | each `/assets/:name` request checks the session and its person, like a screen, so no file of the app reaches someone signed out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | one session read on the main pool per asset; a signed-in browser keeps an asset a year (`private, immutable`, hashed names), so it asks again only after a deploy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A CLI sign-in ends with the browser session that approved it                                                            | its tokens carry that session's `sid`, so the facts a sign-in proved are never more than a day old                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | at most 24 h; `mb login` again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A person approves a code someone else started (RFC 8628 5.4)                                                            | the device flow cannot see who holds the terminal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | the person must type the code; the page names the client, scopes and requesting address, and warns when it is another network's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A person presses Allow for a deceptive client                                                                           | consent cannot read intent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | the consent screen names the client and the redirect host; connections are revocable; audit records `via` and `client_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Text in data steers an agent's answer                                                                                   | the connector returns what the data says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | the connector cannot write or delete; agent rule 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A broken `jobs` container writes wrong marts                                                                            | it must write the marts to do its job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | marts are published only after tests pass; rollback; anfra cannot write them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A broken `jobs` container changes the definitions used for catalog reads or the sync review                             | the jobs image carries `semantic/` and `terms/` so catalog jobs can read them, and every path the sync definition digest covers (`shell.yml`, `pages`, `blocks`, `actions`, `records`, `connections`, `alerts` among them) so the build's `sync_catalog` digest matches the reviewed tree                                                                                                                                                                                                                                                                                                                                                                                                      | these are copied root-owned with write permission only for root, regardless of source modes, and the jobs root file system is read-only; local semantic/.anfra connections, all .git metadata, `.env*` and `*.key` files are excluded; a test fails when `definition_paths.json` names a path the context or the image leaves out                                                                                                                                                                                                                                                                                                                                                                                                 |
| B2/B3: stored answers expose warehouse rows through the app database and backups                                        | pages and streamed CSV reuse a stored run; backup retention, WAL and temporary writes outlive or exceed the live-result limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 256 MiB per result and principal, 2 GiB per deployment, 24-hour read expiry and hourly deletion; an oversized arriving result aborts and is deleted as `answer_too_large`; each read checks access and is audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B9: text in data steers an agent into repeating `csv_url`                                                               | a transcript, client log or receiving tool can expose the whole result; a repeated URL can reach anfra in `aql` or the embedding provider in `search`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the 15-minute bearer link works from any address except a service account's source ranges, while the owner's access holds; revoke its credential or dataset access, delete the result, or set the link's `revoked_at`; audit attributes the download only as `via: download_link`, not to the actual holder                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A secret is readable inside its own container                                                                           | environment variables give each process its scoped secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | B4 separates uid 1001 workers from uid 1000 steps, protects provider files and backups, and keeps the scheduler secret-free; trusted in-process jobs hold the build lane's secrets, execute-only Python and setpriv protect sync credential pipes from exec, and step peers can inspect each other                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Redaction covers only names in `secrets.yml`                                                                            | the runner redacts the values it knows to be secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `mb secrets check` lists every required name; agent rule 1 adds each new name to the manifest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| The operator's age key opens every secrets file                                                                         | the operator edits them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | it is a person's key, kept by that person; containers hold only their own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Metadata of a restricted dataset reaches the embedding provider                                                         | the catalog job embeds names, descriptions and safe lineage summaries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | embedding does not fetch warehouse rows; descriptions are reviewed in git but can themselves contain sensitive text; the operator chooses the provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The clipboard holds a copied value for up to 45 seconds                                                                 | `mb secrets copy` is for a person to paste the value somewhere                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | the entry is marked concealed on macOS; a detached child clears it after 45 seconds if it still holds the value; an agent is denied the common clipboard readers, but a program an agent writes can read it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Redaction misses any transformed value, and any value under 4 characters                                                | `run` redacts the forms it knows (the value, URL-encoded, JSON-escaped)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the person approves each `run`; core names are excluded; a hint never shows more than a prefix and 4 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A value piped into `set` passes through the source command and the agent's shell                                        | `set` cannot tell a piped value from a typed one; the guidance says never to write the value into the command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | the person approves the whole command line, which shows what is piped; `set` reads at most 64 KiB, opens no listener and prints only a hint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| In Codex, a command behind another program runs unasked, even a forbidden one                                           | a Codex rule matches a command's first words; it cannot skip an argument or read a script, so `exec sops -d x` and an `mb secrets` call behind `exec` or `xargs` both pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | agents are not adversaries, and the guidance asks for approval of each call; Claude Code's `*mb *secrets *set*` globs match these inline forms; Cursor asks for anything it does not allow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| In the core repository, Claude Code runs an `mb secrets` call behind another program unasked                            | its settings there ask only on calls that start with `mb secrets` or `uv run mb secrets`, because the wider globs also matched commands that only named `mb secrets` in their text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | agents are not adversaries, and the guidance asks for approval of each call; a project's settings keep the wider globs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A `run` child's environment is readable through `ps eww` and `/proc`                                                    | environment variables are how every process gets its secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | the child is short-lived and runs as the same user, who can read the provider anyway                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A `run` child can read every file the user can                                                                          | it is a command the person approved, running as that user; an empty `HOME` removes only the default places                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | the person approving each `run` is the control; the operator's key and an Infisical session are files of that user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| The AML reader accepts dataset names the api refuses at start (non-ASCII, over 128 characters, only dots)               | `mb check` does not test dataset names against the api's `NAME` rule yet, so such a name fails the deploy, not the pull request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the api refuses to start, so it fails closed; the name check remains a follow-up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| An embedding request the provider billed can go uncounted                                                               | in the job, a read timeout after the request was sent, or a 2xx body that fails to decode, leaves no token count. In the api, a timeout or network failure after the provider's 200 gives `billed: null`, so that request is billed with no row                                                                                                                                                                                                                                                                                                                                                                                                                                                | in the job at most 4 requests per batch; in the api one request per uncached query, under the per-principal query limit; the provider's own usage page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The internet-facing api holds a key that spends money                                                                   | query embedding needs the provider key in the api's environment, so a compromise of the api yields it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the provider's spend cap; a key restricted to the embeddings API (an OpenAI project key, or a Gemini key restricted to the Generative Language API); `rotate_days: 180`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A search question is free text, and it goes to the embedding provider                                                   | a person types what they like, and the api cannot tell a customer's name or a figure from a metric's name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | the provider receives only the question, never rows the api read; with no key nothing is sent; the provider's terms for API data apply, and the operator chooses the provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A signed-in caller can learn from its own request's timing whether a compile, catalog read or result was already cached | a signed-in caller's page read and `/query` answers carry a `Server-Timing` header, a page read's last line and a measured MCP query carry `timing`: per-stage call counts and milliseconds, so a warm cache or a large scan shows more precisely than the total time already shows it                                                                                                                                                                                                                                                                                                                                                                                                                                | only fixed stage names and numbers, never a name, value, path or SQL; only the routes named in `TIMED_ROUTES` carry the header, never a search or a list, whose counts would show a hidden hit; a refusal carries none, so a hidden thing still answers exactly like a missing one; anonymous callers and download-link holders get none; readers of one project are one organisation; `docs/decisions/request_timing.md`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A person can learn whether someone else searched the same text in the last 5 minutes                                    | the query cache is shared by all callers, so a hit is faster than a miss, and `cached` would say so                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `cached` is never returned by a route; the timing signal is accepted: the vector is not secret and the question is not shown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A report audience is absent or changed in the api image                                                                 | the report catalog is generated from project metadata and carries each audience as an access input                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | the image carries the root-owned catalog snapshot; a security test checks that all example report audiences survive serialization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B1: a report in a reader's browser can still send the rows it holds out                                                 | its frame runs the report's code beside the reader's results. Measured 2026-11-01 in Chromium 156 under the policy `docs/decisions/reports.md` gives `GET /report-frame`, against a local listener: images, the frame navigating itself and `fetch` are blocked, but a WebRTC STUN packet reaches any address the script names (Chromium does not recognize `webrtc 'block'`) and a `<script src>` reaches the CDNs. Inferred, not measured: rows can ride a STUN host name or a CDN URL, style and font requests reach their CDNs alike, and `dns-prefetch` leaks a name.                                                                                                                     | a report reaches `main` only through a reviewed pull request, so review reads it as code; `integrity` on its external scripts, which `mb check` is to require (issue 16), keeps a compromised CDN from changing a pinned library; an attacker on a CDN sees only what reaches that CDN; this acceptance covers a reader's browser, while the unattended jobs renderer is covered below                                                                                                                                                                                                                                                                                                                                            |
| B3: anfra's log holds what failed queries quote, outside `audit_event`                                                  | `ANFRA_HIDE_ERROR_CAUSES` changes answers, not logs. Measured 2026-11-01 on 0.14.2 with it set: each failed request's `docker logs` line carries its whole error chain, including a data file's full path, the line of SQL at the error, and, on a syntax error, the AQL with its filter value. A value in a `WHERE` that was run did not appear, whether the query failed or not. Inferred, not reproduced: a database error that quotes a stored value lands there too. Inferred from upstream's docs and compose, the file not opened: `anfra.log` holds the same in `ANFRA_HOME`, a tmpfs, so in memory, gone at restart, with no rotation short of that 512 MiB mount.                    | compose rotates the docker log at 5 files of 10 MB (`compose_security_test.py`); reading it takes Docker on the VM, or `mb dev logs anfra` on a person's own machine, where an agent sees it too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| B2/B3: stored answers expose warehouse rows through the app database and backups                                        | pages and streamed CSV reuse a stored run; backup retention, WAL and temporary writes outlive or exceed the live-result limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 256 MiB per result and principal, 2 GiB per deployment, 24-hour read expiry and hourly deletion; an oversized arriving result aborts and is deleted as `answer_too_large`; each read checks access and is audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B9: text in data steers an agent into repeating `csv_url`                                                               | a transcript, client log or receiving tool can expose the whole result; a repeated URL can reach anfra in `aql` or the embedding provider in `search`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the 15-minute bearer link works from any address except a service account's source ranges, while the owner's access holds; revoke its credential or dataset access, delete the result, or set the link's `revoked_at`; audit attributes the download only as `via: download_link`, not to the actual holder                                                                                                                                                                                                                                                                                                                                                                                                                       |

Two principals holding large pages can keep the 16 MiB main pool full for other principals' large pages; small answers keep their own pool only while fewer than eight principals each hold 256 KiB of small answers.

### Team curation, 7 November 2026

Martin approved the [team curation spec](../specs/2026-11-07-team-curation.md)
on 7 November 2026: teams are existing roles, admins alone curate and MCP is
unchanged. Curation storage and person REST routes now reuse the access design's landed
access design. The screen and CLI show the same refusal message, code and
suggestion. These controls cover the internet and API (B1), API authorization,
Cerbos and Postgres (B2), the maintaining agent (B9), and VM recovery (B10).

- **Asset.** `team_home` and `team_home_item` hold headings, order and stable
  references. They hold no numbers, definitions or permissions. Forged entries
  could steer a reader or leak a restricted name if resolution skipped access.
- **B1/B2.** Browser and CLI call one service with current database roles.
  Each route checks its own credential. Membership permits filtered team reads;
  management requires the access design's `admin/read_access` or
  `admin/manage_access` Cerbos decision before target lookup. Writes require
  the person's original browser session or fixed `mb-cli` sign-in with the
  access design's explicit `access:write` grant: API audience/device flow only,
  at most one hour, no refresh or offline access, bound to the live approving
  session. Reads keep `metrics:read`; read and ops:write grants cannot curate.
  Missing scope refuses with `access.scope_required` before target lookup,
  suggesting `mb login --scopes access:write --url <origin>`. API keys, service
  accounts, MCP tokens, other OAuth clients and anonymous callers are refused.
  Browser writes retain same-origin and CSRF checks. Impersonation reads use the
  target and audit both people; impersonation writes refuse.
  Reads charge the principal's query quota before policy and home lookups.
  Only the first overflow in a window writes a curation refusal; a failed audit
  refuses with 503.
- **B2.** Every home and editor read filters targets with existing dataset
  `describe`, report `view` and preview checks. Values still require `query`.
  Area selection uses only visible metrics. Hidden and missing are identical
  in names, counts, pagination, errors and unavailable editor slots. Audit
  reads and diffs are redacted against current permissions too.
  Responses are `no-store`; authorization, database or audit failure fails
  closed rather than returning a catalog fallback. No new anfra operation.
- **B2.** Migration-owned constraints govern shape, uniqueness and the 50-item
  limit. Narrow fixed-search-path functions run as the access design's
  `access_owner` (NOLOGIN, NOINHERIT, least grants, no runtime membership), not
  `migrator`. They take `access_state` before curation row locks, reread the
  actor and session, then commit a revisioned change and its audit together.
  Edits compare explicit revisions;
  clear repeats without advancing an already cleared revision and cannot erase
  a newer edit with an old revision. Inspect state and audit after a lost reply.
  `api_rw` gets SELECT and narrow EXECUTE only, with no direct curation write
  or generic audit INSERT. Admin and visibility decisions finish before acquiring
  a connection. The transaction refuses changed grants and rechecks the live
  session before using those decisions. No policy call holds a connection or lock.
- **B2.** Curation events are access-class in the reserved `access_` namespace.
  Only narrow `access_owner` functions emit them, including reads, refusals
  and no-change clears. Reuse the access design's SECURITY INVOKER BEFORE INSERT
  trigger: `audit_writer` and `api_rw` cannot insert reserved kinds, forge actor
  context, SET ROLE to the owner or bypass it with a flag. Impersonated reads
  derive both identities from the live context. Ordinary data-event inserts
  cannot attest curation changes; no generic audit UPDATE/DELETE grant is added.
  Migration 0034 labels contextless refusal claims `unverified_principal`, clears
  roles, actor and session, and displays "Unverified claim" in audit reads.
  "Proved" means only that the person has a matching live session. api_rw can
  read sessions, so deny evidence is as strong as curation_apply's session check
  and no stronger. Impersonation requires a live context and both sessions.
  Service-account refusals have no session and intentionally remain unverified
  claims without roles. Claimed principal IDs are diagnostic text.
- **B9.** Headings and target text are untrusted data. Escape screen and terminal
  output; never interpret it as instructions, HTML or a fetch URL. MCP remains
  read-only with unchanged discovery and ranking. Agents can read with an authorized
  person's read-only CLI sign-in. Managed guidance forbids curation changes
  unless a person asks. An agent allowed to use a person's explicit write
  grant can curate during its remaining lifetime, and audit records it. The API
  cannot distinguish that process from the person; an ordinary read login
  cannot curate. Martin approved person-made curation through the screen or
  `mb` alongside rule 14's access exception on 7 November 2026. Rule 6 still holds:
  curation defines no metric, term, report, policy or pipeline.
- **B10.** Encrypted app backups include both tables, revisions and audit at
  the same snapshot as access assignments. Restore loses later edits and clears
  sessions, refresh tokens, device codes and impersonation contexts before
  traffic. Everyone signs in again; old write grants lack a live approving
  session. Resolve references against served definitions and restore trusted
  constraints and functions and owner grants under the access inventories. Archived
  function bodies cannot bypass the reserved-event trigger. Historic names can
  remain in protected audit and backups. No session, token, result or preview
  exclusion is relaxed; curation restore grants no data access.
  Before traffic, the restored schema dump (`pg_dump --schema-only --no-comments
--create metrics_book`) and role dump (`pg_dumpall --roles-only
--no-role-passwords`) must equal a freshly migrated reference's exactly, with
  no line filtered, before any cleanup statement runs. The recovery must hold no
  large object, which `--schema-only` omits. Not compared: comments, role passwords,
  table data beyond the migration hash, sequence current values, objects inside an
  extension, which compare by name only, and objects and settings of databases
  other than `metrics_book`, such as `ALTER ROLE migrator IN DATABASE postgres`.
  Sandbox restore executes no archived function or trigger body.

Implementation review must test all credential kinds, hidden and missing parity,
multi-team filtering, unavailable targets, transactional audit failure, stale
edits, repeatable clear without losing newer edits, scoped writes, forged
reserved events and full restore with current definitions on real Postgres and
Cerbos. Keep current security assertions; name any changed assertion for
Martin under rule 13. No new dependency, container or outbound destination.

### Record store, 24 November 2026

The records work of the [pages spec](../specs/2026-11-24-pages-blocks-actions.md)
adds records: data people write on an entity key or a metric's dates. Records
are data, never definitions. A record type is declared in git, and the deploy
copies it into Postgres. No route or tool changes a type. This entry covers
B2 and the write decision; the routes arrive with issues 09 and 12.

The project's `blocks/` folder is copied into the api image at
`/project/blocks`, owned by root and read-only, through a named build context
that `mb build` stages.

The generated dataset and metric documentation catalog is copied through the
`dataset_catalog` named build context that `mb build` stages. The api image
holds it at `/project/catalog/datasets.json`, owned by root and read-only.
Catalog documentation does not grant access. The metric read path decides
access through Cerbos and records the audit before returning these fields.

- **Asset.** `record_type` holds each type the pages catalog declares.
  `record` holds a record's target and author. `record_version` holds its
  field values, one row per create, edit or hide.
- **Who writes.** The `migrator` owns all three tables. At deploy,
  `migrate.ts` upserts every declared type as `migrator` and sets
  `retired_at` on a type no longer declared; a type declared again clears it.
  `api_rw` has `SELECT` on the three tables and `EXECUTE` on `record_apply`
  only. `backup_reader` has `SELECT` through the migrator's default
  privileges, so the app database backup holds records. No other role has any
  privilege on them.
- **The constraint (rule 3).** A `before insert` trigger on `record_version`
  checks the fields against the deployed type: no unknown field, every
  required field, each value's type, text length, number range, a valid date,
  a declared choice and an existing person. A `before insert` trigger on
  `record` ties the target to the type: an entity key for an entity type, a
  declared metric, dates and narrowing for an attached type. Both refuse a
  retired type, and the `record` trigger refuses an undeclared type as
  `records.type_unknown`. A refusal raises SQLSTATE `MBR01` with a JSON
  DETAIL of `code`, `field`, `value` and `rule`. A hidden version skips the
  field check: it copies the fields of the version before it, which a type
  that later gained a required field would otherwise refuse. The triggers
  apply to every role that inserts, the owner included. The owner,
  `migrator`, can still disable a trigger on its own tables; that takes a
  migration, which reaches production only through a reviewed pull request.
  TypeScript validates no field value.
- **Insert only.** Row and truncate triggers refuse update, delete and
  truncate of `record` and `record_version` for every role, and of a
  retired `record_type`. An edit or a hide is a new version.
- **The decision (rule 5).** `record-store.ts` asks Cerbos before every
  write, on resource kind `record_type` with action `write` and attributes
  `entity`, `edit` and `writers`: the roles of every catalog action whose
  target is the type. `record_type.yaml` allows a principal whose roles meet
  `writers`, and admin always; a type with empty, missing or mistyped
  `writers` is admin's alone. Cerbos down answers `unavailable` (503) and
  writes nothing. A deny is written to `audit_event` through `record_apply`
  as `resource_kind = 'record_type'`, with no record.
- **`record_apply`.** A `security definer` function owned by `migrator`
  with `search_path=pg_catalog, public`, revoked from public and granted to
  `api_rw`. It does not trust the principal `api_rw` names: it first
  requires a live credential of that principal, a person's own unexpired
  session of an unbanned user that no impersonation uses, or a service
  account's unrevoked, unexpired API key or unrevoked key pair. Anything
  else raises `42501` (`record_principal_check`) and writes nothing. It
  records the decision the api passes; Postgres cannot check Cerbos, so a
  compromised api can still write as a principal whose credential is live.
  On allow, in the caller's transaction it writes the `audit_event` row
  first, then the record and its first version, or the next version. A
  refused field, target or audit row rolls back all of it, so a refused
  write leaves no audit row and no record. `edit: own` lets only the author
  add a version, compared by id and kind, so a service account named like a
  person's id is not that person; `edit: none` allows none after the first;
  `edit: role` adds no check beyond the Cerbos decision.
- **Audit.** The row names the action (`record_create`, `record_edit`,
  `record_hide`), the type, the record id, the version and the target. It
  never holds a field value. A trigger on `audit_event` refuses an `allow`
  row with `resource_kind = 'record'` from any user but `migrator`, so
  `audit_writer`, `access_owner` and `sync_owner` cannot plant record
  evidence.
- **Tests.** `apps/api/src/db/records_security_test.ts` proves each case on
  real Postgres with no api in front.

### Record reads, 24 November 2026

The records API adds the read routes: `GET /api/v1/records/{type}?keys=` for an
entity type, `GET /api/v1/records/{type}?metric=&from=&to=` for an attach
type, and `GET /api/v1/records/{type}/{id}/history`. Each authenticates for
the API resource (rule 2), then decides in one concurrent pair of Cerbos
calls: `read` on the `record_type` resource (any signed-in role) and `query`
on every catalog dataset containing the entity's model, or the record's
metric for an attach type. An entity missing from the catalog reads as not
found. A dimension local to a dataset falls back to its prefix only when
its semantic dimension node exists with empty `datasets`, the prefix dataset
exists, and there is no `contains` edge from the dimension to a model. The
fallback ends when the catalog records datasets for every dimension.
The metric's datasets come from `catalog_node`; a metric the catalog
does not hold has none and is refused. A type, a key, an id or a dataset the
person may not use answers `record_type_not_found`, with the same bytes as
a type that does not exist, and the audit row is the same (`record:<type>`, or
a digest for an unknown name). `auditedRead` writes one `audit_event` row for
the read as kind `record_read` before any row is returned (kind `record` is
reserved for `record_apply`'s write evidence); an audit or Cerbos failure answers 503
and no rows (rule 5). An unknown key returns nothing for that key, so a
hidden key looks like a missing one. A read takes 1 to 200 keys, refused as
`records.too_many_keys`. A hidden version appears only in the history.

- **Row permissions.** An entity key must be visible under the person's assigned rules in every contributing dataset. An annotation's immutable narrowing must satisfy each rule for its metric. Reads, history, action writes and status use the same restrictions. A failure to resolve the key cannot authorize the write.
- **History.** The service first looks up the saved entity key or the metric and narrowing, checks current access, then reads the versions. Component-level filters cannot confer access.
- **Narrowing is not access.** `narrow.<dimension>=<value>` only chooses
  which annotations fit a line; it never widens what Cerbos allows.
- **Orphans.** `orphans(type, currentKeys)` lists records whose key left the
  semantic layer and deletes none. No route calls it yet.
- **Tests.** `apps/api/src/rest/records_security_test.ts`.

### Period records and budget owners, 30 November 2026

Wave A of the [budgets spec](../specs/2026-11-30-metric-budgets.md) adds a
record attached to a metric period and a write decided by a metric tag
(`docs/decisions/budgets.md`). Migration `0101_record_budget_periods`.

- **The period (rule 3).** A type with `attach.date: period` takes
  `record.attach_grain` (`day`, `week`, `month`, `quarter`, `year`, limited by
  the type's `grains`). The `record` trigger refuses a start off the grain's
  boundary, an end that is not the period's last day, an undeclared split, and a grain
  on any other type (`records.target_invalid`). It refuses a second live record
  of the type for the metric, period and split (`records.period_taken`) and any
  overlap across grains (`records.period_overlaps`), the existing record's id
  as the value. A transaction-scoped advisory lock on type and metric orders
  concurrent creates, so two writers cannot both find a period free. A hidden
  record frees its period. A period write under any isolation level
  other than READ COMMITTED raises `25000` (`record_period_isolation`): a
  REPEATABLE READ or SERIALIZABLE snapshot could hide a period a concurrent
  autocommit writer committed after it began, and SERIALIZABLE does not fail
  such a pair. The api writes in autocommit.
- **Split budgets, Goals B1 (rule 3).** Migration `0107_record_budget_splits`
  permits a total or one `narrow` key from the attached metric's `split_by`,
  a `metric_values.yml` breakdown key with a text value of 1 to 200 characters.
  `mb check` verifies offered keys in the project files; Postgres checks the
  deployed map, without looking up dimension members. Leading or trailing
  whitespace, controls and non-NFC input are refused as
  `records.target_invalid`. So is, anywhere in the value, every character of
  general category Cf (format) or Co (private use), every Zs space other than
  U+0020, the Hangul and Khmer fillers, braille blank U+2800 and every
  variation selector (U+FE00 to U+FE0F and U+E0100 to U+E01EF); a leading
  nonspacing mark (Mn), which has nothing to combine with, is refused too.
  So is any unassigned code point (`pg_catalog.unicode_assigned`): reserved
  default-ignorable code points such as U+E0080, U+FFF0 and U+E01F0 render as
  nothing, so "DK" beside one would look like "DK". The action route passes a
  split value to the trigger unchanged, and a security test refuses each of
  these values through it as well as through direct SQL.
  Postgres has no category function, so the check is a regular expression over
  explicit ranges of Unicode 16.0, the version Postgres 18 ships. A security
  test compares those ranges with the categories for every code point Postgres
  calls assigned and fails when `unicode_version()` changes, so an upgrade
  regenerates them. The check also covers interlinear annotation controls and
  Unicode tags. It does not claim to reject every visually similar character.
  Alias comparison uses `pg_catalog.casefold(pg_catalog.normalize(value,
'NFKC') COLLATE pg_catalog.pg_unicode_fast)` on the pinned Postgres 18,
  without inheriting the cluster's libc locale. A different spelling with
  the same folded value is `records.split_value_case`, naming the record
  that holds the stored spelling by id, never the spelling. Under the same type/metric advisory lock,
  the check spans every live record of that type, metric and dimension,
  including disjoint periods. The spelling can change after every record with
  its folded value has been hidden.
  B2 reads `_split_value` as a column value and never builds SQL, Jinja text
  or identifiers from it.
  The type/metric advisory lock covers all values. Every live overlapping
  holder is checked: total beside split is `records.split_and_total`,
  different dimensions are `records.split_conflict`, duplicate values keep
  `records.period_taken`, and different periods keep `records.period_overlaps`.
  Different values are allowed only at the same grain and start. Each refusal
  names the holder id, period and split. The target stays insert only:
  edits retain its metric, period and narrow, and audit retains that narrow.
  Budget ownership stays per metric, with no per-value authority.
  Reads of split budgets follow the reader's row rules (Goals C3, G7). A split
  key is a breakdown name, while a row rule names a qualified field, so each
  rule is mapped to the split keys whose breakdown the published catalog binds
  to that field (`metric_values.yml` through `catalog_node`), never from the
  record or the request. A split record is shown only when every rule's key
  holds one of the reader's values. A total covers every member, so it is
  hidden from a reader any row rule limits, as is a split by another dimension
  (a channel budget for a country-limited reader) and a split under a key no
  breakdown binds to the rule's field. A breakdown bound to a field without
  its model maps to no rule: a dataset can be named like a model, so
  qualifying the field with the dataset could bind it to a different field.
  A split key of the metric's `split_by` that the metric's catalog nodes bind
  to different fields refuses a row-limited reader's list as
  `records.split_binding_conflict` (409), naming the key; a reader with no row
  rule needs no mapping and reads every level. A record's history answers such
  a conflict like a missing record, so the refusal never confirms that an id
  exists. The list, its count and a record's history use the same mapping; annotations keep narrowing by
  qualified fields. Action visibility (`action-row-scope.ts`) still matches
  qualified fields, so a row-limited person cannot act on a split budget.
  The goals service holds no database handle: it reads budget records only
  through the record service's list, so its `entered_by` and `budgeted`
  answers follow the same mapping, and its budget amounts come from the plan
  metric through the query service under the same row rules.
  The existing definer entry point, invoker trigger, search paths, grants and
  function signatures stay unchanged. The security-barrier publish view exposes six
  period columns through `jobs_rw` without granting record table reads;
  non-period warehouse tables keep their columns. Removing split declarations
  keeps existing split rows and their period metadata published. Deployment
  refuses changing the date kind while any live record remains, as
  `records.declaration_narrowed` on `attach.date`; type locks serialize creates
  with this check. An empty type uses dlt's destination-preferred writer to
  preserve all columns without DuckDB inferring a JSON placeholder column.
  The down migration refuses live splits before restoring 0101 and the old
  security-barrier view and grants.
- **Closed periods (rule 15).** A day before the first day of the current UTC
  month is closed, and a period with one closed day is closed, because the
  plan spreads a period over every one of its days. The `record` trigger
  refuses its create, and the `record_version` trigger refuses its edit and
  hide, whichever function writes them (`records.period_closed`, field
  `attach_from`, the boundary as the value). A closed period's plan, a year or
  quarter budget once its first month closes included, changes only through
  git.
- **The decision (rule 5).** A type with `edit: owner` names
  `owners_from`, tag keys. For its writes `record-store.ts` reads the record's
  metric (from the target on create, from the stored record on edit and hide)
  and that metric's tags from `catalog_node`, leaves out `label:` tags, and
  sends `owners_from`, `metric` and `metric_tags` on the `record_type`
  resource. The derived role `budget_owner` (`record_owners.yaml`) matches a
  principal holding `<team>_budget_owner` for a tag `<key>:<team>` with the key
  in `owners_from`, and only when `P.attr.principal_kind` is `person`: budgets
  are for people, so a service account that declares the role writes none.
  Each attribute is checked for presence and type first.
  `record_type.yaml` grants write to `budget_owner` and admin, and its
  `writers` rule no longer applies to an `edit: owner` type, so the roles of
  an action that writes budgets do not set them. A new team is a tag in git
  and a role assignment through People or `mb access`, under `access:write`
  and transactional audit; no policy changes.
- **The basis comes from Cerbos.** The two rules that allow an owner write,
  `budget_owner_write` and `admin_write`, output the roles the allow rested
  on (`matched_roles`). `record-store.ts` asks through the authorizer's
  `decide`, keeps the output roles the principal holds, and turns an allow
  with none into a deny it audits (`allowed_without_owner_role: true`). A
  project whose own copy of the policies predates owner writes has a
  `writers` rule that allows the action's roles, `viewer` included; that
  allow carries no output, so it writes no budget. `mb check` refuses an
  `edit: owner` type while `record_owners.yaml`, its person check, the rules'
  outputs or the `writers` exclusion are missing (`budgets.policies_outdated`).
- **Decision inputs.** `record_apply` and `record_apply_unchecked` take
  `decision_inputs`. An allowed write to an `edit: owner` type without them,
  with a non-array `metric_tags`, `owners_from` or `matched_roles`, with no
  matched role or one the principal does not hold, or for a metric other than
  the record's own, raises `42501` (`record_owner_decision`). A compromised api still decides, as before; the
  binding stops a decision taken on one metric's tags from writing another
  metric's record, and keeps an alert explanation from writing a budget. The
  inputs and the matched roles go into the write's `audit_event` row as
  `after.authorization`, a deny's included. A denied create also keeps the
  attempted metric, period, grain and narrow. A denied edit or hide keeps
  the immutable stored target, without any field values. Impersonation is refused before
  Cerbos and again by `record_apply`'s credential check.
- **Atomic budget sets.** The declared action route accepts at most 400 budget
  items. Before catalog reads or record work, input checks cap decimal text at
  38 digits across integer and fraction and refuse duplicate metric periods
  and split values, naming both indexes. These are request bounds; PostgreSQL
  still owns the declared scale and range. Every item passes the existing action, dataset and row visibility
  checks, then gets its own `record_type:write` decision. `setBudgetBatch`
  groups the `record_budget_set` calls in one transaction, with metric locks
  acquired in sorted order. That helper is a `migrator` definer, callable only
  by `api_rw`, and calls `record_apply` for every item. It converts decimal
  strings to PostgreSQL numeric, finds the live period and split record, and
  versions it. Single budget creates and record-id edits use this same helper
  and require exact decimal strings; JSON numbers are refused. An unchanged value still passes `record_apply` checks; a local
  subtransaction discards the redundant version and retains its authorized
  audit with status `unchanged`. A refusal rolls back all record writes and
  their success audits. The denied decision is recorded after rollback without
  asking Cerbos again; the action audit records other refusals. Dry runs
  roll back all record writes and keep the per-item action decision audits.
  Impersonation and non-person principals are refused. Numeric budget reads
  and diffs leave PostgreSQL as decimal strings, without JavaScript numbers.
  Batch refusal fields name zero-based item indexes; hidden resources retain
  the ordinary fixed not-found response. The security proofs are
  `services/budget-batch_security_test.ts`.
- **Residual risk.** The catalog's tags are as current as the last publish:
  a tag changed in git changes owners at the next deploy. The owner role is
  `<team>_budget_owner` for every `edit: owner` type; a second such type would
  share it. `mb check` refuses a listed metric with two teams' tags
  (`budgets.several_owner_tags`), so one team sets each budget.
- **Tests.** `apps/api/src/db/record-periods_security_test.ts` (Postgres, no
  api) and `apps/api/src/services/budget-owners_security_test.ts` (the shipped
  Cerbos policy), and the `RecordTypeWriters` Cerbos suite.

## When this model must be updated

### Approved access boundary, 7 November 2026

A security review of this boundary (person credentials, CLI scope and
browser impersonation; protected columns, narrow functions and audit; an
agent using a person's explicit grant; local operator recovery and restore)
found no credential or authorization bypass. What it established, and where
each control is tested:

| Control                    | Implementation and tests                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Database authority         | `apps/api/src/access/database-access.ts`, `access-storage_security_test.ts` and `transaction_security_test.ts`: matcher, role and attribute constraints, live union, last-admin serialization and reserved audit events                    |
| One access service         | `apps/api/src/services/access-management.ts`, `rest/access-management-credentials_security_test.ts` and `rest/cli-access_security_test.ts`: the person's own sign-in, current database grants and Cerbos inside the write transaction      |
| Explicit CLI write grant   | `apps/api/src/auth/oauth.ts`, `authenticate.ts` and `apps/cli/src/metrics_book/remote/store.py`: the fixed mb-cli device grant, at most one hour, no refresh, a separate origin-bound `access-write.json`                                  |
| Browser-only impersonation | `apps/api/src/auth/impersonation_security_test.ts`: admin targets excluded by policy, hard 900-second expiry, read allowlist, both people audited, no bearer escape                                                                        |
| Local recovery and restore | `apps/cli/src/metrics_book/project/local_access.py` and `stack/runner/tests/jobs/restore_test_security_test.py`: operator-only pending claims, the initialized guard kept, sessions, tokens, codes and context data cleared before traffic |

Access adapters authenticate explicitly. The service refuses non-person,
non-mb-cli and missing-scope callers before any target work, and raw Better
Auth admin routes stay closed. Runtime roles cannot write assignments or
suspension fields directly; `access_owner` has narrow audited functions, the
local claim function is migrator-only, and generic audit writers cannot forge
reserved access events. Callers without access permission get the same 403
`forbidden` for hidden and missing targets. Admins have no hidden targets,
because Cerbos checks one global `access` resource; a missing target gives
them 404 `access.target_unavailable`.

Legacy assignment-file parsing remains only for isolated security fixtures
in `apps/api/src/access/project-access.ts`, and `stack/project/api.Dockerfile`
keeps the optional legacy file copy for image fixtures. Neither has a
production admission call site. Removing them needs its own rule 13
disposition.

The implemented lock order is narrower than the dated design's requirement
that every identity writer lock singleton state first:

- Admission reserves state before proved identity and session writes through
  the transaction-bound adapter.
- Statement triggers reserve state before access-table writes, user deletion
  and updates of provider proof, address or suspension fields.
- Unproved foundation users, profile-only updates and ordinary credential
  bookkeeping stay independent of that singleton. They cannot remove an admin
  anchor. Issuance and connection revocation share the person's row barrier.
- Sign-in audit runs after the identity transaction releases its locks.
  Access mutations and reserved audit rows still commit together.
  Real Postgres tests prove that the listed writers wait, and that a function
  refuses after a committed suspension removes its target session. Local claims
  refuse committed anchor bans (`access_last_admin_check`) and competing
  pending claims (`access_bootstrap_pending_check`). Waits on access-table
  DELETE are outside this proof.

Scoped person-admin changes now use the shared access service and narrow
`access_owner` functions. The service checks credential kind, channel, scope,
lifetime and request structure before acquiring a database connection. Writes
then take the state lock, reread the actor, ask Cerbos and commit the mutation
with its reserved audit event. Reads ask Cerbos in a plain transaction without
taking the state lock and commit `access_read` with the requested resource.
Refusals retain the verified principal kind and attempted resource. SQL owns
matching, ASCII folding and role/attribute unions for persisted identities,
sign-in facts and address previews. Restore recognizes these function names
and excludes their archived bodies.
CLI writes require the fixed mb-cli API device grant with `access:write`,
at most one hour and no refresh. Browser writes keep same-origin checks.
Database mode resolves current roles for credentials, browser guards and
People. Invitation admission and its audit share the identity transaction.

The CLI stores an explicit access write grant in origin-bound
`access-write.json`, using the same owner/mode/link checks as the ops grant.
Access changes select only that grant and never refresh or upgrade the read
login. Environment service credentials refuse before sending a change.
Local previews redact matcher values, attributes and reasons and make no
request. Mutation results use transactional audit evidence. Writes never retry.
Local bootstrap and recovery use MIGRATOR_DATABASE_URL from the operator's
launch environment and record the project name, OS user and UID. They lock
state before checking command mode and staging a claim. Bootstrap refuses
initialized state; recovery refuses uninitialized state and retains every
anchor. Neither issues a session. Init's optional bootstrap metadata stays in
ignored local state and never enters a project image.

Every session create locks access state and calls access_admit_person in its transaction.
User creates admit when proved or inside Better Auth endpoints. Only unproved users
outside endpoints bypass admission; they cannot acquire a session through the adapter.
Only pinned Better Auth's in-process AsyncLocalStorage context sets the endpoint marker.
Request headers, cookies and bodies cannot set it.

Production startup selects database admission before the first assignment or
initialized marker exists. It refuses any assignments.yml directory entry,
including a dangling symlink, before reading its content. The approved rule 13
patch replaces assignment-file parser refusals. Retained KEEP parser and dev-guard
fixtures have no production admission call site. Initialization never selects
file authority.
Project images retain the exact legacy file copy for existing image fixtures.
Database projects build with service declarations alone.

Development bootstrap runs `mb access bootstrap --if-needed` through the local
Docker daemon. The one-off CLI container and the dev API receive the local migrator
connection. It requires both dev sign-in locks and records the project and
process OS user and UID. The shared state
lock makes an existing live dev claim an idempotent no-op. A missing dev claim
on initialized state refuses; starting dev never silently invokes recovery.
The claim issues no session. The ordinary proved sign-in accepts it atomically.

Restore excludes archived login and impersonation data. The operator procedure
clears these tables before traffic resumes, including data from older archives,
while keeping assignments, bans, audit and initialized state. The pinned schema
restores trusted access guards. Browser impersonation is implemented below.

Martin moved people's access assignments into the database, administered by
People and `mb`. The [dated design](../specs/2026-11-07-people-access.md) and
[decision record](../decisions/people_access.md) record his approval of
`31c3b34f` with three cuts: "Yes, cut them". The implementation above covers
scoped administration and browser impersonation. Production admission uses database grants. Retained legacy fixture controls
remain subject to their separate rule 13 approval. Existing controls elsewhere
in this model continue to apply.

- B1: only an admin person's own live sign-in can change access. People and
  `mb` apply changes directly through one service with a fresh Cerbos decision.
  Service accounts, API keys, MCP tokens, anonymous and impersonated sessions
  cannot change access. All raw Better Auth admin routes stay closed. Each
  change and its audit row commit together, naming the person and recording
  `via: web` for People or `via: cli` for mb. CLI writes require an explicit
  `access:write` grant, obtained with `mb login --scopes access:write`, at most
  one hour, no refresh or offline access, fixed mb-cli device flow/API audience
  and a live approving session. Read and ops:write grants cannot change access;
  ordinary daily read refresh cannot obtain the write scope. Missing scope
  refuses with `access.scope_required` and the origin-bound login suggestion.
  Duplicate creates hit the unique matcher key, edits compare revisions, and
  revoke/suspend repeat safely. A lost reply is checked through state and audit.
- B1: Better Auth's bounded browser-only impersonation carries the target and
  original actor. No target allowed any Cerbos admin action, nesting or mutation
  is permitted, regardless of role name. The service creates the session through
  Better Auth's internal adapter without a user.role projection or plugin role
  bypass. Cerbos decides data requests as the target; audit holds both people.
  Static code needs no extra policy; authenticated shell context supplies a
  fixed banner and Return control on every screen. Token issuance and bearer CSV
  links are refused so a read capability cannot escape the impersonation.
  Its hard limit is 15 minutes, enforced and audited on the next authenticated
  request; no end task runs. CLI and MCP credentials cannot start or stop it.
  Block GET /api/auth/list-sessions and POST /api/auth/revoke-session,
  /revoke-sessions and /revoke-other-sessions while impersonating, before Better
  Auth handles them. Only Return and sign-out are control exits.
  The runtime uses cookie-only POST /api/auth/impersonation/start and /stop,
  and GET /api/auth/impersonation/context for the shell and report host.
  Request entry checks both sessions and current grants before admission.
  The signed original-session cookie is parsed by Better Auth at request entry.
  Ordinary sessions perform no impersonation lookup. Removing that cookie
  cannot expose the target session: the transaction-bound database adapter
  refuses impersonated session lookups unless request-local guard admission
  names that exact session. This also covers Better Auth's session endpoints,
  consent and device approval, regardless of cookie whitespace or duplicates.
  Return and sign-out run before anonymous credential preflight and retain
  the origin check. Valid reads take no access state lock; observed endings
  still use the transactional end function. Checks and independent policy plans
  share the bounded Cerbos queue. Declared admin actions are reread through the
  policy loader for each check, so policy reloads cannot leave a stale list.
  Cerbos plans every declared admin action without fixing a resource ID;
  conditional resource grants also exclude the target. An unavailable plan
  refuses the read. The operation allowlist permits query POST and named
  data reads. New operations stay closed. Audit records fixed operation names,
  never a bearer download path. Result pages and CSV use the browser cookie;
  impersonation creates no bearer download link. Session and OAuth credential
  resolution refuses impersonated sessions outside the checked browser context.
  Return and sign-out work after expiry or lost admission. Return revokes the
  target session; sign-out revokes both sessions. Session IDs in context history
  have no foreign keys, so revocation can remove the sessions. Narrow
  access_owner functions derive both audit identities from the stored context.
  Creation and suspension commit the context change and audit together.
  The next authenticated request records an observed end once under the state
  lock. No background end reconciliation or static-resource policy is added.
  Tests: apps/api/src/auth/impersonation_security_test.ts, with real Postgres,
  Cerbos policy plans and anfra query/CSV reads.

- B2: assignments, invitation states and bans become app-database assets.
  Array and JSON CHECKs on assignments enforce role/attribute shape; a pending
  address row carries its invitation expiry. No provider registry is needed.
  The serialized last-admin guard counts role admin. A policy suite and required
  access_admin_guard check require exactly that role to get manage_access,
  refusing conditional, wildcard or policy-overlay bypasses. Roles are resolved
  from the database at each request. Narrow functions commit access changes
  and audit together, owned by access_owner (NOLOGIN, no runtime membership,
  least grants), not migrator. Revoke api_rw's table-wide user INSERT/UPDATE;
  explicit column grants exclude role and all suspension fields. No ban_expires
  or automatic unban. Suspension is checked by admission and credential use.
  PostgreSQL readiness provisions access_owner locally through fixed trusted SQL
  before dependent services migrate, including on existing volumes. Its role and
  membership matrix is checked under an advisory transaction lock; unexpected
  privileges refuse readiness. The API and migrator gain no CREATEROLE. Direct
  migration callers must await PostgreSQL health; the readiness gate is not a
  database-level connection barrier.
- B2: audit_writer cannot forge access history. A SECURITY INVOKER INSERT
  trigger permits reserved access_/impersonation_ events and actor context only
  from access_owner. Runtime roles cannot SET ROLE to it; no caller-set flag is
  trusted. Impersonated reads use a narrow function deriving both identities.
  Migration 0035 removes api_rw's write grant on session.impersonated_by.
  Its role checks stop API bugs from recording impersonation or applying access
  changes for a non-admin. They cannot stop a compromised api_rw: it can insert
  a session for any person, including an admin. The database cannot distinguish
  a provider-backed session from a forged one. Such sessions pass the admin checks
  in both impersonation_start and access_apply and permit admin-attributed audit.
  Closing that boundary requires session creation behind access_owner with
  provider proof. Phase 8 does not implement it; Martin accepted the gap on
  10 November 2026 (docs/decisions/auth.md, "The database stops api bugs, not
  a compromised api").
  Impersonation audit accepts only the browser and data read actions the API emits.
  Access writes cannot edit local or recovery claims. Access reads require a
  matching live person session. Session UPDATE grants exclude identity columns
  and created_at, so api_rw cannot change an existing row's identity or creation
  time through UPDATE.
  Every access_owner function places pg_temp last in its search path.
  Session checks cap sign-in at 24 hours and impersonation at 15 minutes from
  creation. Better Auth disables session refresh. Suspension requires a reason
  exactly while banned, and preview digests must match the stored PNG bytes.
  Generic audit modification remains forbidden, including to the function owner.
  The state lock precedes tuple locks for assignment/context writes, user
  deletion and updates to provider proof or suspension fields. BEFORE STATEMENT
  triggers enforce this order for direct SQL. Actual invitation admission must
  reserve state explicitly before inserting an identity. Unproved foundation user creation,
  profile updates, codes, tokens and sign-out do not take that lock.
  CLI issuance and connection revocation serialize on the same person's row
  before code/token writes, without blocking other people. Nested adapters share
  the transaction's client. Plain successful sign-in audit runs after commit;
  refused attempts retain their audit after rollback. Neither waits on a separate
  audit pool while holding identity or access locks. Reserved access changes and
  their audit still commit together through the narrow functions. Pending device
  polling retains its backoff on protocol refusals. SDK expiry cleanup commits
  only before issuance starts; every issuance exception rolls back.
- B2/B10: backup preserves grants, bans, initialized state and audit. Before
  traffic resumes, restore drops all sessions, refresh tokens and device codes,
  and clears impersonation contexts. Everyone signs in again. The assignment
  file is removed
  before the first release; a leftover is refused, never loaded into live state.
- B9: an agent a person lets run `mb` with their explicit access:write grant
  can change access during its remaining lifetime, and the audit shows it.
  The ordinary read login cannot. Martin accepted person-made CLI changes on
  7 November 2026. The API cannot distinguish the agent's process from that
  person. The managed project AGENTS
  block says agents do not run access-changing commands unless a person tells
  them to; that instruction governs conduct, not credential use. Rule 14's
  wording stays "No agent holds a production credential that can write."
  Its access and curation exception is changes made by a person through People,
  the curation screen or `mb`, with their own sign-in and transactional audit.
  CLI changes need explicit `access:write`; a read login cannot change either.
  Agents run access-changing or curation-changing commands only when a person
  tells them to. Definitions and deployments
  retain reviewed git as their authority. No service or MCP credential can
  make access changes.
- B10: bootstrap and recovery are local operator commands with an explicit
  address, provider and audit identity. Recovery also requires a reason.
  No network recovery route or open first-user claim exists. The operator's
  credential reaches the local process through the trusted launch environment,
  never the agent. Provider ownership proof remains required before sign-in.
  Recovery adds a pending claim while initialized stays true, preserves every
  counted admin and never disables the last-admin guard. Corrupt state with no
  counted anchor must be restored, not repaired by switching off the guard.

Residual risk: a compromised admin browser or a process using the admin's
explicit CLI write grant can change access as that person until it expires.
A server operator can recover admin rights by design. Keep unattended agents
outside the operator context.
Attribution and file modes do not isolate processes running as the same
trusted user. A database restore can
restore revoked grants; the operator reviews access before reopening traffic.
The design lists changed security-test subjects and the replacements that need
Martin's explicit approval under rule 13. No assertion changes in this issue.

### Changes that require an update

In the same pull request as a change that:

- adds, removes or moves a container, a network, a volume or a published
  port;
- adds a kind of route or credential, or a public path;
- adds an outbound destination, or a new kind of data leaving the stack;
- changes a database role or its grants;
- changes what the anfra proxy passes;
- changes where a secret is read, or which container reads it;
- adds a local listener, or a new way a secret value reaches or leaves `mb`;
- adds a third-party component that runs inside the stack or instructs the
  agent: an image, a skill, an Action.

And when a residual risk changes: anfra opens its core, row-level security
lands, Better Auth closes #11317, or a security incident shows a gap. The
security review (`agents.md`, rule 3) asks every time whether the change
moved a boundary.

### Preview rendering in jobs

`GET /report-preview`, `GET /report-preview-frame` and
`GET /report-preview/assets/*` are private code routes. Each authenticates a
live API bearer for `report_preview`, signed for exactly one declared role.
Cookies, API keys, MCP tokens, other accounts and unnarrowed tokens cannot
open them. There is no anonymous principal or session fallback. Only the
preview frame's authenticated 200 replaces the normal framing policy with
`REPORT_FRAME_POLICY` and `SAMEORIGIN`; all responses are `no-store`.
The separate entry has no person shell or preference reads. Report metadata,
definitions, dataset descriptions, queries and result pages use the existing
API services, Cerbos and `audit_event`, attributed to the account and role.

Page previews use `/page-preview?path=<path>&theme=light|dark` and hashed
JS/CSS/WOFF2 assets under `/page-preview/assets/`. The same live, one-role
`report_preview` bearer check protects them, with no session fallback and
`no-store`. Shared content and blocks render inside a memory-history router without the SPA shell.
The page-only allowlist adds public brand JSON, look CSS, WOFF2 brand fonts,
page answers, metric metadata, record-type reads and the exact
`/api/v1/catalog/tree` read for the live page's prose link resolution.
It also admits `GET /api/v1/alerts` for the alerts block. The datasets of the
alert rules a page names join its declared datasets, and an alerts answer naming
any other dataset is aborted with `preview_dataset_undeclared` before the
browser sees it. Cerbos and audit still decide the read in the API.
A guide's bridge and drivers blocks add the exact
`GET /api/v1/metrics/{dataset}/{metric}/bridge` and `/drivers` reads. The
asked metric's dataset must be declared, or the request is aborted before it
reaches the API. An answer whose metric or any visible line, term or influence
comes from another dataset is aborted with `preview_dataset_undeclared`
before the browser sees it. Only an entry that is exactly `{"visible": false}`
counts as hidden; any other entry needs a declared dataset. Every 2xx answer is
checked, not only 200, and a bridge or drivers answer with a key outside the
answer schema is refused. A page's declared datasets include what its
equation, bridge, drivers and areas blocks read beyond the metric each names,
taken from the project's own definitions: the metrics they show through
`metric_tree.yml`, as `mb book coverage` expands them, and for an areas block
every metric tagged `tier:north_star` and `importance:critical`. The
explanation reads the tree through the catalog service, so the token's catalog
scope, and with it the stored PNG's download check, covers those datasets.
The page's own read, `POST /api/v1/pages/<that page>/read`, is admitted with
its path matched literally and a body of only filters and an entity. Its
lines do not name their datasets, so the runner first asks the same body
for its plan, which runs no query, and aborts the read with
`preview_dataset_undeclared` unless every planned dataset is declared; the
read's answers then add their result IDs to that render's. A render's read
carries no alerts line: its alerts block asks `GET /api/v1/alerts`, so the
plan check and that request's check together cover every dataset it reads.
Report hosts, assets and report reads are refused in page mode. Shell,
preferences, administration and traversal stay blocked. Queries still require declared
datasets; result IDs must come from that render. Account, network, identities
and limits stay. Filter defaults travel in the page answer. This stops being
right when the host needs another read; extend contract and security tests first.
Role-scoped `page_preview` rows have the report store's constraints and grants.
Downloads decide Cerbos on the page and datasets, audit before release and use
the bounded response pool. Only passed runs at the deployed SHA are visible.
Hidden and missing answer alike. Backups exclude PNG data; `backup_reader` has
MAINTAIN for dump locks and cannot SELECT it. The trusted restore inventory
accepts the page table and its exact primary-key and run foreign-key names.
Entity previews query the first
ascending value from the page's declared datasets as that account and role.
No visible value records `preview_entity_empty`. A slash, backslash, control
character, "." or ".." records `preview_entity_invalid`. Both skip the render
and remove its PNG.

The internal `report_preview` network has exactly `api` and `jobs`. It adds
no access to Cerbos or Postgres beyond jobs' existing `data` network.
These code routes have no route rate limit and write no audit rows: they serve
static code only. Data routes still authorize, limit and audit every data read.
The browser runs in a uid 1002 child, group 1002, no supplementary groups or
capabilities, with a minimal environment. Linux refuses rendering unless the
parent worker has euid 1001. Each render has a private writable HOME and temp
directory that a stdlib helper removes as uid 1002, receiving only the path
over stdin and no credentials. The worker retains CAP_KILL, enables its
subreaper and kills and reaps every new descendant, including detached double
forks, before another step can inherit secrets. Pipe reads have a deadline and
a 5 MiB plus 1024-byte stdout cap; PNGs reject bytes after IEND. The uid 1001
worker keeps the private JWK and obtains one short-lived token per role per run,
refreshing after 540 seconds before the 600-second expiry; it
passes the token to the child over stdin, never argv, environment, HTML,
storage, a URL or recorded step output. The driver and Chromium inherit no
worker credentials. Each browser context blocks service workers. The frame's
CSP refuses WebSockets; there is no Playwright WebSocket mock. Chromium uses
`--proxy-server=http://127.0.0.1:9`, `--proxy-bypass-list=<-loopback>` and
`--host-resolver-rules=MAP * ~NOTFOUND`. It also disables non-proxied WebRTC
UDP, DNS prefetch and QUIC. The resolver rule stops the measured TURN DNS
lookup that the proxy alone did not stop. The closed proxy prevents the measured TURN TCP, STUN and
preconnect bypasses of HTTP routing. This is a browser setting, not a network
boundary.

Headless Chromium runs with `--no-sandbox`: Docker's default seccomp profile
refuses the measured unprivileged user-namespace operation, and the image has
no setuid sandbox helper. LinuxKit allows that operation with
`seccomp=unconfined`. On the Linux VM, this restriction depends on Docker's
profile and the kernel configuration. It is not a LinuxKit kernel guarantee.
Native renderer code can reach jobs' networks and the one role token, which
works from another host until its 600-second expiry. It cannot read uid 1000
or uid 1001 environments, memory or file descriptors, or read or write marts,
build or backups. Build belongs to 1000:1000 at mode 2770 and marts to 1001:1000 at 2750.
The root entrypoint upgrades only the pinned marts root ownership before its
permanent worker drop. Capability-free owner helpers set shared store controls,
without granting root DAC_OVERRIDE or FOWNER. Anfra and
step children use uid 1000, and serve_init, the worker, backup and restore use
group 1000. The renderer's group 1002 cannot traverse those volumes.

The renderer can write private temp files, public /tmp and /dev/shm. Files
planted outside its private HOME can persist until the container restarts.
The /tmp tmpfs is bounded; filling it can fail the next render's setup.
/dev/shm is another writable tmpfs. Neither path is a private store for other
steps. LinuxKit has no Yama, so these measurements
prove uid and non-dumpable permissions here, not Yama ptrace restrictions.
Rendering stays in jobs by Martin's decision. A hostile merged report must
have no more access than a hostile merged pipeline step. A separate renderer
container would remove jobs' network reach and is not built here.

The jobs image copies headless shell's native library closure from a build
stage with pinned Debian packages. Mesa/Gallium, LLVM, X11 servers and the
extra font collections stay out of the runtime. WenQuanYi and only the Sans
faces from Liberation preserve the previous default-font metrics. Report fonts
still come from
the verified asset files. Only the browser's English UI translations remain;
ICU retains every report locale. The bundled Node runtime is stripped of
unused symbols.

The worker passes the report's declared datasets into the renderer. It records
every dataset requested by the page and refuses an undeclared or malformed
query with `preview_dataset_undeclared` before forwarding it. Result pages must
name a result produced by that render's allowed queries. Refusals persist even
if the page catches the error, so no PNG is stored. An empty declaration permits
only renders without dataset queries. The API's git SHA check excludes earlier
renders when this enforcement is deployed; no query evidence column is needed.

The route handler attaches that token only to the configured API origin and
an explicit method and path allowlist in `jobs/report_previews.py`. It fetches
without following redirects so a redirected credential cannot escape the
allowlist. A report or page preview is opened at `PUBLIC_BASE_URL`, as a
person's browser opens it, so it is drawn under the frame policy production
serves, whose `font-src` names `PUBLIC_BASE_URL` alone (unchanged). A request
to exactly that origin (scheme, host and port, no userinfo; a
`PUBLIC_BASE_URL` with a path, query, fragment or userinfo rewrites nothing)
meets every check the API's own origin meets, the path allowlist and the
dataset checks included, and is then fetched from the API's internal origin
at the same path and query, with the token and no redirect followed. Only
that origin is rewritten, only to the API; another origin, port, scheme or
look-alike host meets the guard as before, and the kit sheet takes no public
origin. Other API paths, including preferences, operations and credential
administration, are aborted. Brand locale and currency travel in the
authenticated report definition response. The renderer does not fetch
`/brand/brand.json`; that path remains blocked for report renders. Every
render, report, page, kit sheet and sign-in alike, loads a project's own font
file only from the API's `/brand/fonts/<name>-<weight>[-italic].<woff2|woff|ttf|otf>`
by GET, with no query and no percent-encoded form, and fulfils it only when the
API answers it as that extension's font type; another `/brand/` path, a
traversal or another host is aborted. The only external URLs answered are exact entries
in `stack/runner/preview_assets.lock.json`, fulfilled from immutable image
files without a token and with CORS for integrity checks. The image build
verifies both digests; runtime verifies SHA-256 again. Chromium archives are
SHA-256 pinned per architecture with build-enforced checksums. Nothing is fetched from
a CDN during a render. A missing asset fails that render and records its URL
with an API or asset-lock origin plus SHA-256 of the rest. Every other URL is
hashed in full, hostname included. The stored field is at most 256 characters,
even for an oversized host from an untrusted child.
The worker hashes blocked URLs received over the private child pipe before
forming a diagnostic; child output is untrusted. The report's own text is unchanged.
A failed preview step's detail carries a `code` from a fixed set and, beside
it, either the hashed `url` of a blocked request or a `cause` that names the
request whose answer set the failure. A cause is built only from fixed sets: a
route template from a short list (never the requested path, which can name a
page or a record), a stage, an HTTP status and an API error code. The worker
checks every part against those sets again when the child sends it and drops a
cause with any part outside them, so a cause carries no free text, path or
answer body.
A page that would print a block still loading fails with
`preview_block_not_drawn` instead, in the preview step and in the
`page_exports` step. Its detail carries `field`, a fixed `rule` and
`suggestion`, and a `value` list of up to 8 block names from the untrusted page
and child. The worker re-checks each name against `BLOCK_NAME`: a place of at
most three digits each and a kind from the web's block registry or `custom`,
anything else becoming the fixed placeholder `unnamed_block`, never dropped. It deduplicates and keeps at most 8. The
names come only from attributes the SPA writes: place indexes and the block
kind or custom block name from the page file, never row values. The export
fails on the count of rendered loading states, so a refused name still fails
it, and the query that counts them is bounded and fails the render on timeout.

The template account has only `viewer`, key pairs only and a 90-day key age.
Its optional core secret is `REPORT_PREVIEW_PRIVATE_JWK`, delivered only to jobs. Project declarations name
any additional audience roles it needs. No operations role is added.
The job decodes the whole 1280 by 800 PNG before a per-key transaction, keeps
the old row on a failed render, and removes obsolete report/role rows only
after every render passes. No reports removes all rows. Only rows from passed
runs with the served git SHA are visible. A preview failure records a failed
`preview` step and reports to its own Gatus endpoint; the chain stays passed
and doctor gains no finding. Backups already exclude these reconstructible
real-number PNGs, as the encrypted dump test proves.
Explicitly disabled previews record no step or heartbeat, and monitoring omits
their Gatus endpoint. Enabled previews without a key record `preview_key_missing`.
Pages without a declared `report_preview` account record `preview_account_missing`
with the file to change and a suggestion; nothing renders and no token is asked for.

PostgreSQL has a 256 MiB shared-memory ceiling within its existing 1 GiB
container memory limit. The template's parallel Profit queries exhausted
Docker's default 64 MiB shared-memory filesystem even with serialized reads.

The preview step has a 360-second total budget, below backup's 600-second
lock wait. Exhaustion records `preview_budget_exhausted` and leaves remaining
PNGs unchanged. Any failed or incomplete batch prevents obsolete-row pruning.
Projects with principal-dependent resourcePolicy or rolePolicy dataset rules,
including wildcard resources and imported definitions, must disable previews
with `reports: { previews: false }`. Dataset principalPolicy rules are also
incompatible with role-wide previews. The registered `preview_attributes`
check refuses these combinations while rendering is enabled.

Only the authenticated report_preview key-pair principal with exactly one role
has a 600-read per minute allowance through the dataset query service. Search
and other callers retain the ordinary 60-read allowance. Other principals keep
60 reads; Operations and anonymous limits are unchanged. Preview hosts serialize query submissions
and skip superseded requests before admission. People's hosts retain their
existing scheduling. A cancelled superseded request does not close a preview:
a POST query, or a POST to the page's own read on its exact read path, that the page aborts
(net::ERR_ABORTED) on the API origin. Explicit routed refusals fail it as
net::ERR_FAILED, a replacement read passes every check again, and the settled
marker decides live queries and reads.
Audit rows distinguish cancelled queue waiters from queue deadlines. The job
does not retry overload responses blindly.

Protected static assets admit a signed live session or a signed ended impersonation within GET or HEAD requests to one asset path segment. Ended impersonations can also load the SPA's fixed HTML without a preference lookup and GET /api/auth/impersonation/context, so Return remains available. The guard's allowlist keeps every data and write operation closed. This request-local scope serves the loaded asset map and cannot admit an API operation. Unexpected policy-loading failures record both impersonation identities before propagating the error.

### B12: Railway deployment

Railway puts every project service on one private network, so a compromised
service can reach anfra, Cerbos and Postgres. The Railway images now bake in
Cerbos configuration, Postgres initialization and anfra's data source. The
`mbr write-data-source` command reads the warehouse type from `stack.yml`.
The Dockerfile supplies the fixed password-free reader URL
`postgres://warehouse_reader@postgres.railway.internal:5432/warehouse` through
`WAREHOUSE_READER_DATABASE_URL`; the command refuses a URL holding a password.
Runtime `PGPASSWORD` supplies the password. `/repo` and the baked data source
are root-owned and read-only.
The project Postgres image defaults to uid 999 and gid 999; local named-volume starts prove initialization, PGDATA ownership and restart with init enabled. A root-owned empty mount refuses uid 999 with permission denied. Railway requires RAILWAY_RUN_UID=0 to prepare ownership, and this path still starts as root before dropping privileges. Real local starts prove both outcomes, including a restart after the root override.
The anfra image disables its own apps and MCP with `--no-apps --no-mcp` and
hides error causes.
The operator maps the 11 bootstrap password names from the provisioning host
file only to Railway's `postgres` service. Other services receive only their
own client logins and declared secrets through explicit platform mappings.
Railway still has no network rule that restricts callers to the api. Its root
filesystem remains writable because Railway does not provide Compose's
`read_only: true`. The build also adds a Postgres health check, but whether
Railway runs Docker health checks is not proven.

Local image tests prove file ownership, modes, the anfra command and API access
through the baked data source. They do not prove Railway's volume ownership,
`VOLUME` handling, image users, `RAILWAY_RUN_UID=0`, health-check behavior or
private networking. These remain NOT PROVEN until Martin completes steps 4 to
6 of `apps/docs/src/content/docs/deploy/railway.md` and the "For Martin to verify
on Railway" checklist below.

For Martin to verify on Railway:

- Confirm `*.railway.internal` names resolve, whether the private network is
  IPv6-only, and whether the data source needs TLS or `sslmode`.
- Confirm `RAILWAY_RUN_UID=0`, volume ownership, `VOLUME` handling for Cerbos
  policies and Postgres data, and that Railway honors each image's `USER`.
  The override is required on postgres and jobs. Confirm the root-owned Postgres mount starts with it and refuses uid 999 without it; this path still starts as root.
- Confirm jobs stays running and its deploy log has no `inherited hard
RLIMIT_CORE is 0` line. With hard 0 the root entrypoint refuses before
  launching the secret provider and the container restarts, so an
  in-container limits check cannot run there, and Railway cannot run jobs
  safely until its hard core limit is above 0.
- Separately read `cat /proc/1/limits` in the api and anfra containers and
  confirm their hard core limits are not 0. Compose ulimits do not apply to
  those containers on Railway either, and nothing else checks their limits.
- Confirm there is no public domain or TCP proxy on anfra, Cerbos or Postgres.
- Confirm Postgres has no added capabilities or `no-new-privileges` control,
  whether Railway supports `shm_size: 256m`, and whether it runs Docker
  `HEALTHCHECK` commands.

## Infrastructure review, 10 November 2026

B2's mounted HBA confines postgres to its socket and SCRAM logins to their databases, including on existing volumes. core.yml declares every host-held bootstrap password.
B2/B10 migration 0036 replaces backup_reader SELECT with MAINTAIN on all twelve excluded tables, including session, jwks and verification. MAINTAIN is PG18's least grant for pg_dump's lock, but also permits ACCESS EXCLUSIVE locks. A leaked backup login could block sign-in by locking credential tables. Migration 0113 does the same for `password_credential` and `password_link`, and recovery replays it when they exist. Recovery clears inherited SELECT defaults before restoring ACLs and replays these restrictions. Tests cover all roles and restored credentials.
B6 confines monitoring credentials to victoriametrics and loopback; redirects remain refused.
[Infrastructure decisions](../decisions/infra_boundaries.md) bound the shared stores, internal Gatus status and anonymous warehouse format check.

## Export review verification, issue 08

B6 adds fixed GitHub.com GET metadata through the existing guarded fetcher.
Issue 16 injects a fine-grained personal access token only into api, scoped to
one repository with Administration: read, Contents: read and Pull requests:
read. It has no write permission. No destination credential, rows or host
mutation enters this path. Unsupported protection and incomplete visibility
refuse as sync.review_unverified.

B8 requires protected-base ownership, effective coverage of classification and
executable inputs and all CODEOWNERS locations, stale-approval dismissal, admin
enforcement, no bypass actors and approvals of the exact PR head behind the
merged deployment SHA. A new ownership file cannot bootstrap its own gate. The
proof is anchored in history. It walks first parents from the deployed SHA to
an `activation_sha` that a person records in operator configuration, never in
the verified tree. A missing or malformed activation refuses. Every merge on
the walk must pass the per-merge proof with byte-identical effective CODEOWNERS.
A direct push, a delegation, its revert or an owner change breaks the chain
until a new activation is recorded. The walk refuses beyond six merges, to stay
within GitHub's rate limit (docs/decisions/reverse_etl.md). Residual risk: the
proof trusts the activation commit's whole tree, so a careless activation
vouches for unreviewed content. With protection off, an admin can push a merge
commit of an approved pull request head with any tree, and GitHub records it as
the merge. The verifier reads the reviewed head commit and refuses unless its
tree equals the merge commit's tree. Branch protection must require up-to-date
heads (`required_status_checks.strict`), so an honest GitHub merge always has
its head's tree. Any merge changes the deployed SHA and pauses exports until the
startup verifier establishes fresh evidence for that deployment.
The trusted API verifier writes the existing audited authorization evidence,
refreshes every 60 seconds and invalidates on failure. Evidence expires within
300 seconds. Jobs and mb verify cannot write that evidence.

B1's exported verification adapter authenticates each GET, authorizes and audits
through Cerbos ops/read and reads bound evidence only. Hidden and missing
selectors have identical responses. Issue 14 owns route registration; issue 16
owns production startup and failure handling. No production export is activated
by this change. A project without sync declarations makes no review request.
Live smoke checks remain open for Martin: confirm the selected GitHub API
version is accepted, confirm the empty bypass-allowance response shape, and
confirm approval dismissal after base retarget, confirm fine-grained PAT
responses omit `x-oauth-scopes`, and confirm GitHub accepts
`required_status_checks.strict` with an empty list of required checks. See docs/build/sync_review.md for supported
cases and handoff.

## Export authorization, issue 09

B2 gains the API sync service in `apps/api/src/services/sync.ts`. It reads one
admitted request at a time from Postgres, woken by NOTIFY with a 250 ms scan,
through one api_rw connection, one listener and the authorizer's one sync slot
of at most 1,000 ms. It commits audit and grant only through `sync_decide`.
Late, busy, unavailable or refused work leaves no grant.

Caller identity moves from `job_request.requested_by`, which jobs can write, to
`sync_caller`. Only api_rw may execute `sync_enqueue_manual`, `sync_caller_for`
and `sync_caller_decide`, all owned by sync_owner. Only sync_owner reads it;
backup_reader holds MAINTAIN so pg_dump can lock it. The record holds credential
identifiers, never secrets, and authorizes for 20 minutes. Each manual or
preview grant revalidates the credential, asks Cerbos for the caller and the
account, and audits both, including a failed or late check. A caller binds to
one invocation; a jobs-rebound request finds none. The retention job, through
`sync_caller_prune`, deletes a record 7 days after it expires. Restores skip its
rows.

Discarding pending dlt work is a granted operation. Only a
person's caller may record it, Cerbos decides it with admin-only ops `discard`,
and `sync_decide` grants it only to that bound caller, never to a scheduled
invocation. Its grant carries zero counts, cannot release a read or fund a
send, and its result is audited. A retained preview binds its `failed_run_id`
through the invocation's job request, as resume does, and `sync_decide` refuses
an id that is not a failed run of the same sync.

The account comes from deployed `access/service_accounts.yml`, refusing admin
and agent_readonly roles and a shared account. Fields and classification come
from the root-owned `catalog/syncs.json` in the api image, never from a
jobs-written bundle or claim. The service refuses to start unless the catalog's
definition digest equals the reviewed deployment's. The reviewed inputs include
`stack.yml` and `transform/package-lock.yml`. Semantic, page, custom block and
write inputs use the same `definition_paths.json` allow-list as the jobs image.
Pages admit recursive `.yml` definitions; actions, records, connections and alerts
admit top-level `.yml` definitions. `mb check` refuses `.yaml`, nested write files
and other unselected files in those roots, apart from digest exclusions and empty
`.gitkeep` placeholders made by `mb init`. Blocks admit top-level `.js` files,
matching the current page compiler's source format; its snake_case name check
still refuses invalid names. The API stages only checked compiled scripts from
the page catalog, preserving the existing compiled-block boundary. Other block
files and empty-folder placeholders reach neither image's definitions nor a sync
reader and do not change the digest. Covered links still refuse before selection;
the shared cache and secret-path exclusions apply before file-type checks.
Any `stack.yml` change requires
fresh review evidence. For a sync image built through `mb build`, every installed
dbt package is a Git commit named by a full SHA-1 in a lock covered by the reviewed
digest. Changing a package's files needs a lock change and fresh review.
Known package versions also match the core pin table. Known packages at versions
outside the table use their known repository and a full locked revision reviewed
by a person. A SHA does not prove that
a commit is safe. For unknown packages, it does not prove that the commit belongs
to that repository's history. Those packages stay a human review.
The package build stage refuses a lock rewritten by dbt and checks installed
folders one for one against the lock, including project names and Git HEADs,
before deleting Git metadata. Private Git credentials are unsupported. Repository
URLs require canonical HTTPS syntax. A named list of special use suffixes and
wildcard DNS services is refused. Public reachability is not proven. Package symlinks and lock subdirectories are refused. The build checks the
complete declared dependency closure and rejects unrelated entries.
A manual caller's recorded
selection decides whether only the served generation qualifies. The bundle digest jobs records only selects which
bundle the reader authenticates. A compromised jobs can still request deployed
syncs for live publishes, as the spec accepts; it cannot choose the account,
recipient, fields or classification. Production wiring and the image stage
remain issue 16's. The 512 MB/one CPU container measurement is open.

## Metric owners, titles and followers

Owner assignment and title changes cross B1 and B2 as access-style writes.
They reuse the live original person sign-in, access lock, current database roles,
one-hour CLI `access:write` grant and cross-site protection used by curation.
Cerbos decides `metric/assign_owner` with the current `owner_team` tag;
projects may delegate to their team's lead in git. Titles require `admin/manage_access`.
Only the narrow `access_owner` definer writes these tables and reserved audit events.
An audit failure rolls back the change. Runtime roles have no direct table writes.
Following is a personal setting bound to the authenticated person, without a target person override.
Dataset query permission filters owner reads, follower counts and follow lists;
hidden metrics answer exactly like missing ones. Impersonation cannot write.
Recipients resolve signed-in person IDs by folded email; invited owners have no ID yet.
Recipient resolution checks current database grants and dataset query permission
through Cerbos before returning any person ID. One parallel decision batch uses
the pinned SDK's single-principal requests, with datasets batched for each person.
Owner assignment refuses a target without query access. A direct pending invite
can name an owner before sign-in, under the roles resolved by `access_person`.
Personal follow writes use a per-person transaction lock and the existing rate
limiter. They never take the global access-state lock. Removing a person's own
follow works after access is lost and discloses no hidden metric existence.
Person deletion clears folded-email owner and title rows as well as follows.
Encrypted application backups retain these settings. The trusted restore inventory names their tables, constraints and definer.
Agents change owners or titles only when a person tells them to.

Offline full recovery replays the metric people definers' exact EXECUTE grants
after restoring their ownership. PUBLIC and runtime table writes stay revoked.

## Metric definition facts from the build, 30 November 2026

Two pieces of git state now cross B1 inside a metric's detail answer (REST
metric detail and MCP `get_metric`), for a metric the caller may see:

- `technical_owner`: the `owner` that `access/domains.yml` gives the metric's
  dataset's domain. `mb build` writes it into `catalog/datasets.json` beside
  the metric's documentation. It names who answers for the data and decides
  nothing. A team name crosses every channel. An email follows the people
  access rule (`docs/specs/2026-11-07-people-access.md`): it crosses only a
  person's own browser session and `mb`, the first-party CLI, whose token is
  issued to the fixed `mb-cli` client. MCP, any other OAuth client, an API
  key, a service account, the public demo, an export renderer and an
  impersonating admin get the field left out. `technicalOwnerFor` in
  `apps/api/src/services/metric-facts.ts` decides it, and
  `catalog-facts_security_test.ts` proves each channel against the real
  catalog service.
- `changes`: how many commits touched the AML file that defines the metric,
  and the latest one's subject and committer date. `mb build` reads them with
  `git log` on the host, in the project's own checkout, and bakes them into
  the same file. No author, email, hash or diff crosses. A subject is prose
  people wrote: it goes through the same per-name replacement as the
  metric's documentation, so a hidden metric or field it names by key is
  withheld. Accepted residual: a subject that describes hidden data in plain
  words, as any commit message can, is shown to readers of the metric. The
  public demo serves the subjects of the demo project's own history. A
  shallow clone or a build without git leaves the field out.

`split_by` names only dimensions of the metric's dataset the caller's
`VISIBLE` rule holds, that AML hides neither alone nor by their model, and
whose policy tags the caller either unmasks or gets a grouping mask for
(`GROUPABLE_MASKS`); a lineage-locked dimension is left out. `used_on.pages`
counts only pages Cerbos shows the caller, after the blocks the caller may not
see are dropped. Tests: `catalog-facts_security_test.ts`,
`apps/cli/tests/test_dataset_catalog.py`.

## Declared action writes

`POST /api/v1/actions/:name` authenticates its own caller, applies the shared
request body cap and the admin and curation cross-site guard, and admits no
impersonated write. Definitions remain in git. The deployed action catalog
supplies roles and target; caller input cannot select either. Admin and
service accounts need a role listed by the action like everyone else.

The service and the records reader use the same `recordDatasets` function.
An entity type requires query permission on every dataset containing its
model, read from the catalog. An entity missing from the catalog reads as
not found. The prefix fallback requires an existing semantic dimension
with empty `datasets`, an existing prefix dataset, and no `contains` edge
from the dimension to a model. It ends when every dimension has catalog
datasets. An attached type requires query permission on every dataset of
its metric. An action checks all of those datasets and
`action:run` in one Cerbos batch.
A missing action, a refused action and an entity with no queryable dataset answer with
the same not-found body. A dataset catalog or Cerbos failure also audits a deny and
answers `action_not_found`, so it does not reveal a known action. The logger
records its cause category and request id, never request values. It audits
before checking the action's declared field names and required fields. It never repeats Postgres value rules.
The record store then decides `record_type:write`; `record_apply` verifies
the live credential and enforces ownership, edit rules and type constraints.
It writes the record and its audit row in one transaction. Audit failure
leaves no record. Record SQLSTATE refusals retain their code and field.
Dry-run performs the same decisions and database checks, rolls back the
record transaction and persists only action audit rows marked `dry_run`.
Both real and dry runs record a store refusal in a separate deny audit row
with its code after rollback, including when the store's own deny audit row
was rolled back.
Connections return audited `501 actions.connection_not_yet` and send nothing.
Pages, custom blocks and the CLI share this endpoint. MCP has no write tool.

Page answers carry action forms only after Cerbos allows action/run and query
on every dataset containing the entity's model. Record type fields and keys
require record_type/read and the same dataset query decisions for entity
types. Attach definitions require record_type/read; their values still
require query on every dataset of the requested metric when read.
The action route still decides every write.

### Alert checks, recipient inboxes and the alerts writer

The publish job calls `alert_check_enqueue` only after recording a passed
switch. The definer requires that publish evidence, deduplicates by run and
notifies `alert_check`. `jobs_rw` can execute it but cannot write notifications
or records. `api_rw` can select the queue and finish checks, but cannot insert
requests. An enqueue failure records a failed `alert_check` step without
undoing the publish.

One API worker holds a database advisory lock while draining. LISTEN wakes
it; a periodic scan catches lost notifications. The queue pins its requested
time, so retrying a check uses the same period. Recipient assignments and
roles come from current database access state and are resolved once per check.
Notifications are saved before any follow-up is opened. Recipient, rule and
follow-up failures are isolated and counted in `alert_check.failures`; a refused
write or a query quota does not suppress another recipient or rule. Cerbos must allow query on
every dataset of the metric before the alert service evaluates that person.
Its queries use the shared query service and audit as that recipient, with
`via = alert_check` and the check id in `client_id`.

Denied recipients are never evaluated. They receive a notification only if
an authorized recipient of the same check saw a trigger. A withheld item
contains no value, change, group values or follow-up id. Empty groups collapse
all triggered groups to one notification for that recipient, rule and period.
If nobody may query, no query or notification is made. Row policies will
invalidate this choice, as recorded in the pages decision.

`notification_apply` only inserts notifications and their `notify` audit rows
in one transaction. Unique keys suppress rerun duplicates and return no new ID.
A separate `notification_attach_follow_up` definer links a record only when
this check inserted the notification and the record matches its rule, period
and group. It audits `attach_follow_up` in the same transaction.
Inbox routes authenticate independently, require a person and filter by that
person's id. A read of another person's notification answers like a missing
id. Inbox reads check current dataset permissions and redact stored values,
changes, groups and follow-up ids after access is lost. Marking read refuses
impersonation and uses a definer with transactional audit. Marking all read
uses the same caller filter and definer in one transaction, with one `read_all`
audit row. An audit failure rolls back every read marker.

The core `alerts` principal has role `alerts`. `record_apply` admits it only
for `create`, with `status: open`, `via: alert_check` and a pending check as
its credential. The API binds a follow-up to the type named by its alert rule, then the record
store asks Cerbos on that type. This rule-to-type limit is enforced in the API,
not in the database. The definer admits the core writer for any attachable type
while a check is pending. Project service accounts and roles cannot take the
reserved name `alerts`. Postgres also refuses that service-account name.
`alert_follow_up_apply` serializes rule, period and group, calls `record_apply`
and stores its idempotency key in that transaction. Audit failure leaves no
record or notification. The jobs role cannot execute either writer. Closing
uses the ordinary action endpoint and its existing credential, dataset,
record-type and action decisions.

`POST /api/v1/alerts/{rule}/test` checks its own credential and admin
permission, refuses impersonation and requires `dry_run: true`. It evaluates
through the same recipient path and writes only audit rows. Preview queries
remain authorized as each recipient. Audit rows retain that recipient's ID and
roles, use `via = alert_test`, link the admin request ID and name the admin in
`preview_actor_id`. This foreign key names the asking person only for
`alert_test` rows. The reserved access-evidence columns remain unset and their
writer guard is unchanged. Preview queries charge the asking admin's quota, leaving
recipient quotas available for real checks. The preview answer includes a
failure count so refused evaluations cannot look like quiet rules. The admin receives values, changes and groups only if
Cerbos also allows that admin to query every dataset of the metric. Otherwise
preview items are collapsed and withheld like denied-recipient notifications. It never calls
the notification or follow-up definers. Definitions still change only in git.
The down migration retains the new audit channels. It refuses removal while
preview evidence exists, so the preview actor cannot be discarded.

Security proofs for the phase session: `services/alert-checks_security_test.ts`
and `rest/notifications_security_test.ts`, with real Postgres, Cerbos and anfra.

### Page Markdown exports and MCP reads

`POST /api/v1/pages/{path}/export` authenticates for the API audience.
`get_page` authenticates for the MCP audience and reaches the same export
service. Without a path, `get_page` lists only the pages Cerbos allows the
caller to view. It changes no definitions or records.

Export resolution reads only the built page catalog. Cerbos first decides
`view` on the page. A hidden page answers exactly like a missing page.
The service next checks the resolved format switch, then asks Cerbos for
`export` on that same page resource, including its audience and shell group.
It writes the export decision to `audit_event` before loading catalog
content, reading records, evaluating alerts or querying anfra. Audit failure
refuses the export. Disabled formats answer `pages.export_off`. PDF and
PowerPoint enqueue a bounded render as the requesting person, as described below.

Markdown uses the caller's principal for the existing query, catalog, alert
and record services. A block naming a dataset the caller cannot query is
omitted, including its metric definitions. A denied record or alert read adds
no placeholder or hidden count. Filters and entity parameters use the same
calendar and dimension filter logic as browser pages. Table exports contain
only the first result page and name the authenticated stored-result CSV
route when CSV is enabled. Markdown and MCP responses are not cached.

`get_page("book")` and `get_page("book/areas/<area>")` are answered by the
book service instead of the export service: the overview lists only the guide
pages and areas the caller may see, and an area the caller may not see answers
`page_not_found` like a missing page. Each read writes a `view` row on `book`
or `book:areas/<area>`. The equation, bridge and drivers blocks read their
values through the page's own query reader, so each is a Cerbos-decided,
audited read under the anonymous work, byte and deadline limits.

The queued contract returns a 202 export id and status, followed by polling
`GET /api/v1/page-exports/{id}` for a 202 status or a completed file. Polling
checks its own credential and requester ownership. Completed downloads require
fresh page and dataset decisions and an audit before reading the unexpired file.

### Declared connection action queue

`POST /api/v1/actions/{name}` now queues outbound writes across B2 and B7.
Cerbos decides the action and its entity's datasets before the decision audit
and declared-field checks. Only an operation on the deployed connection's
allowlist may queue. The API receives no connection secret and makes no
connection HTTP request. Impersonated sessions cannot enqueue a write.

`action_send_enqueue` is API-only. It atomically inserts an enqueue audit row,
a pending send and its grant, then notifies `action_send`. A failed audit or
constraint leaves neither send nor grant. Dry runs exercise the same database
constraints in a rolled-back transaction, leaving only the dry-run audit.
The complete JSON body, `{action, entity_key, fields}`, is capped at 32 KiB.

The grant binds the send id, connection, operation, the deployed operation digest
and SHA-256 of the UTF-8
Postgres jsonb text of that body. It expires after ten minutes. The existing
isolated lane credential, `sync_grant_consumer`, can read only
`action_send_pending` and execute `action_send_take`, `action_send_finish` and
`action_send_recover`.
It cannot insert a send, create a grant, change a binding or extend expiry.
`jobs_rw` has no action-send rights. Taking locks the pending row, compares
all bindings and consumes the grant once before returning the sending row.
An expired take marks the send failed with `grant_expired`. Finishing accepts
only done or a failure from the closed reason list, and only once after take.

API startup and a ten-second timer call `delivery_reconcile` even when the last
outbound feature has been removed. This API-only definer reads the migrator's
`delivery_configuration` singleton; callers provide only the expected project
identity and declaration digest, never cancellation lists. A mismatched or
stale identity does nothing. Migrator deployment writes this row atomically
with record declarations and refuses a different project name. Renaming
requires an explicit operator identity migration with the old API/jobs stopped.
Each pass locks at most 100 action and 100 notification rows with SKIP LOCKED,
cancels removed action bindings and disabled channels, expires pending grants,
and terminalizes sends abandoned beyond one minute. Fresh sending rows and
consumed grants are preserved. No grant is recreated or released for retry.
Only backup_reader can read the configuration directly; the API cannot mutate
it. This boundary has focused real-Postgres regression coverage; execution and
independent security review remain deployment gates.

The jobs half must send the exact canonical body whose digest it consumes,
resolve only the declared operation, and keep connection credentials in the
isolated lane. It must not retry a consumed grant. POST widens the existing
sender's idempotent PUT/PATCH scope and requires the jobs-side guarded sender
review before delivery is enabled. This queue adds no API egress or credential
path. A worker crash after take can leave `sending`; the next scan marks sends
older than one minute failed with `sender_failed`. Recovery has only that fixed
transition, never restores a consumed grant and never retries an uncertain send.
An actual database recovery is different from ordinary sender reconciliation:
the archive can predate a delivery that already reached its destination. Before
any recovered API or sender starts, the recovery runbook deletes restored action
grants and terminally fails pending/sending actions and external notification
deliveries with `sender_failed`. It preserves action, delivery and audit history
and inbox state. The reason records uncertainty; another send requires a new
explicit request after checking the destination. The sandbox archive inventory
accepts the named Pages tables and skips known function and view definitions;
it never installs those archived executable bodies. Its notification timezone
CHECK predicate comes from trusted core SQL, as do the existing predicates.
The sender child has a 15-second lifetime. Consuming a grant does not prove a
destination accepted the write, and the API never resends it.

`GET /api/v1/actions/sends/{id}` checks its own credential, audits the read,
and returns only status, closed reason and times to the requester (including
principal kind) or an admin. Hidden, invalid and missing ids return the same
not-found answer. It returns neither field values nor connection declarations.
The CLI and drawer poll this route; neither can create delivery authority.
Proofs: `rest/actions-connection_security_test.ts` and
`rest/actions_security_test.ts`, against real Postgres and Cerbos.

The operation digest is SHA-256 over the UTF-8 compact JSON array containing
origin, method, path and the declared credential name, in that order.
A changed deployment cannot redirect a previously authorized send: the worker
consumes the grant using its queued binding, then compares its current descriptor
with the queued digest before any HTTP request. A changed or missing declaration
finishes failed without blocking subsequent pending sends.
The digest contains no credential value.

### Page PDF and PowerPoint export render credentials

The page export service authorizes and audits a request before committing its
export row and job. Only the requester can poll or download; download rechecks
Cerbos page export and every rendered dataset before reading the file. Expired
exports read as missing. The file constraint caps a PDF at 20 MiB and PowerPoint at 50 MiB and checks
their headers. Backup excludes the page_export table's data.

The jobs role claims one pending row through page_export_claim, generating a
random single-use grant whose digest is the only stored credential. The grant
expires five minutes after enqueue. The exchange endpoint checks that credential
itself, atomically deletes its digest and stores a digest of a new read bearer.
The bearer lasts at most three minutes, bounded by the grant deadline, and dies
when the job finishes. No grant or bearer is stored in job_request or run output.
The requester must be a person with a live original connection; impersonation
and service accounts cannot enqueue. Every renderer request rechecks that
connection and current database roles.

The API independently enforces the preview read allowlist, exact page, theme and
filter URL, declared datasets, and required dimension/entity query filters.
The query service enforces the export's bounds on every query it runs for a
page export principal (`apps/api/src/services/page-export-conditions.ts`), so
no route, MCP tool or service read can leave them out. It refuses a dataset
outside the export's query datasets, record sources, alert sources and record
attachment sources with the page read's 403 `forbidden` on `dataset`, before
Cerbos or anfra. It adds the pinned current/comparison date conditions for the
dataset (`exportScopedInput`) after public query validation; a condition the
input already carries is not added twice, and the page read adds them with the
same function. Two reads the export bounds another way run without the pinned
periods, still inside the export's datasets. An alert's read under its pinned
source receipt and reference date passes `boundByExport: "alert_receipt"`,
honoured only with the alert's own source check. A row-scope check of which
entity keys the requester may see passes a `RowScopeCheck` receipt that only
`visibleEntityKeys` in `apps/api/src/services/row-scope.ts` mints, for one
principal, dataset and entity-key query; the query service honours it once
and ignores a forged one. Another opt-out needs a security review. SDK-only
custom datasets derive that date from authorized catalog metadata; truncated
metadata or conflicting date settings refuse the export. The allowed range
includes both current and comparison periods, and datasets without a
configured date remain nontemporal. A trend block with its own `window`, or a
month trend, reads its own range and a comparison (a year earlier for a
month trend or `prior_year`), both computed by `trendRanges` from the page's
reviewed definition and filters; a malformed window falls back to the page
range. The export adds those ranges only to the pinned dates of the datasets
of that trend's metrics; every other dataset keeps the page range and its
comparison. Within one dataset the pin bounds days, not blocks: any query
the render bearer runs on that dataset may read any pinned day. Trend notes
get one exact attachment scope per attached metric and distinct trend range,
from that trend's first day to its last, and none for a trend with
`annotations: false`; a request for any other `from` is refused. Besides the
scope's own keys, a notes read may carry only `include_narrower=true`, which
the trend sends; any other key or value is refused. The key only widens
which notes of the same metric and range match, to include notes narrowed on
a dimension the page leaves unfiltered; the reader's row rules and their
Cerbos decision on the type and every dataset of the metric still apply, so
the PDF shows the notes the reader's own page read shows. Custom blocks use the same restricted
blank frame host. Paged query results carry their originating export id in
Postgres. The API's column-scoped INSERT grant includes that provenance field;
it cannot update result metadata or supply the database-owned creation clock.
The bearer may read only results from that export, owned by its requester, in
its declared datasets. It cannot read another result belonging to the same
person or mint CSV credentials. Blocks omitted from the requested format add
no datasets to the render grant. The per-metric owner read is bound to those
datasets; profile reads and owner writes remain unavailable to the render
bearer. Record reads are restricted to the page's types and entity key.
History routes also require a declared history block and a record of that
exact entity. Downloads recheck those record-type permissions as well as their
datasets. The bearer cannot reach normal screens, auth, MCP, writes, downloads
or another page. Query authorization and audit continue through the ordinary
service as the requester. Its query answers never mint download-link
credentials. Browser routing binds scheduled page previews to their declared
alert rule names too; exports enforce that rule scope at the API. The existing
dead proxy, disabled DNS, fixed asset pins, no redirects, and uid 1002 child
with a deadline and bounded output remain in place. Native browser compromise
retains the documented jobs-network risk; this change does not claim a new
network sandbox.

The bearer's allowlist (`exportReadPath`) gains one POST, its own page read
(`POST /api/v1/pages/<the export's page>/read`, spec
`docs/specs/2026-12-02-page-query-planner.md`, D5), so an export draws from
one planned, merged read as the live page does. The path is matched
literally, as the page's GET is: another page, another method, a suffix and
an encoded or traversal spelling are refused before any service runs. The
body must hold exactly the export's filters and at most its own entity, so
the read cannot ask for other filter values. The read runs as the export's
principal and keeps a block query's bounds (`exportScoped` in
`apps/api/src/services/page-read-export.ts`): it plans only the blocks the
export's format draws, at its pinned reference date; a planned query on a
dataset outside the grant, or one without the export's dimension and entity
filters, is refused for its parts and never runs; every other query gets the
export's pinned periods as conditions, as the query service adds them to
every query of a page export principal.
Each query is then decided, audited, masked and stored with the export's id
like any query. `POST /api/v1/query` stays on the allowlist: the plan leaves
some blocks to their own queries (trend tabs past the first, a table keyed
to records) and interactions still use it. This stops being right if the
read gained a body field that could reach data the export's own blocks
cannot.

The credential checks the body only when its Content-Type matches the
route's JSON validator exactly (`application/json`, or a `+json` type, with
parameters). The route reads a body under any other type as empty, which
is the page's default filters, so the credential refuses it rather than
judge a body the route will not read. Accepted: the bearer may send `"plan": true`. That
answer runs no query and shows the export page's planned queries, each with
its dataset, the blocks it serves and its AQL, only for queries inside the
export's bounds; a query outside them is listed as refused, without its AQL.
It is the same page the export already renders, with the same filters, so it
shows nothing the bearer's block queries do not already send. Accepted: each
render writes two page-view audit rows, one for the runner's plan check and
one for the read. Both are decided by Cerbos as the requester, so the audit
shows two views of the page for one export. This stops being right if the
audit is used to count page views.

### Guarded delivery of declared actions

B7's sender now accepts a deployed connection operation as well as a reviewed
sync adapter. It re-reads the exact allow entry at binding; callers cannot
substitute an origin, method, path or authorization header. Path substitutions
are scalar and percent-encoded. POST is admitted only for a declared action;
the sync descriptor remains restricted to idempotent PUT/PATCH. Both use the
same vetted DNS, checked-address TLS dial, no-redirect policy, five-second
deadline and 32 KiB request/64 KiB response bounds.

The trusted sync supervisor scans the action queue and listens on `action_send`.
It serializes action children with sync children under the existing lane lock.
The child runs core-only imports as non-dumpable uid 1003, receives the grant
consumer login and just the selected connection credential through the protected
pipe, and removes them from its environment before work. Sync children, build
steps and the report renderer receive no connection credential. The destination
sees the exact canonical body whose digest the API granted. Consuming the grant
commits before the request. A changed operation digest or missing declaration
consumes authority and records failure without network access, so an obsolete
queue entry cannot starve later actions. Peer text never enters result records.
A failed or timed-out child is reaped before its consumed send is marked failed;
no automatic resend occurs after an uncertain destination response.

Local TLS and real-Postgres tests are in `action_lane_security_test.py`.
Docker and Linux uid-boundary proofs remain required before activation.

Notification delivery uses the same serialized isolated dispatcher. Its child
receives only the grant consumer credential and the enabled channels' declared
NOTIFY names. Those names are refused in sync and action child credential modes
and absent from build and renderer environments. The sender admits only the
core's exact Resend and Slack operation descriptors, including origin, POST path,
authorization header and content type. Projects cannot change these endpoints.
The same DNS, TLS, body bounds and deadline apply to each request. Slack lookup
and posting are separate bounded requests inside one consumed notification batch;
the dispatcher never retries a batch after an uncertain outcome.

Projects with declared connection actions or enabled notification channels activate
the same isolated lane even when they declare no syncs. Image generation, Compose
repair and runtime checks agree on this boundary. Jobs role checks and isolation
requirements still apply. The API reverse-ETL deployment-review preflight applies
to declared syncs; action-only and notification-only projects do not enable that
API runtime. Actions use their own current authorization and audited grants;
notifications use the recipient authorization described below. Their definitions
still change through reviewed project commits. Warehouse sync preparation remains
conditional on actual sync declarations.

Alert checks read the metric, its dataset dependencies, their policy tags and
template labels, and the current catalog generation in one PostgreSQL statement.
The catalog publisher hashes the paths and contents of the AML it parsed. The
anfra image computes that hash independently on its own build inputs and adds a
reserved metric named for the digest to each dataset. Each notification query
selects that metric alongside the amount and grouping, for both periods of a
comparison. A mixed deployment cannot resolve the expected field. The API also
checks its value in every returned row. The marker is stripped from dataset
metadata and does not open a new anfra operation or network route.

A person can choose delivery channels for each alert rule visible to them.
Settings list rules through the same published-source and dataset authorization
used for alerts. Preferences only narrow delivery for an existing recipient.
At event creation, the queue records whether the item belongs in that person's
inbox. Before provider release, each item in a digest must still have that
channel enabled for its rule. Changing preferences keeps prior inbox history.

A creator's personal alert binds to their user ID and version in PostgreSQL.
One initial check is queued for that rule without obtaining a project publish
grant. Subsequent checks use the normal published dataset queue. The worker
resolves the creator's current roles and uses their dataset and row permissions
for each evaluation. The database binds the stored notification to the same
active rule, version, creator and published source. Project rule names cannot
use the format reserved for generated personal IDs.

Personal provider delivery requires explicit authorization of the reviewed
notification, including link-only notices for row-scoped data. The database
rechecks the rule and access revision when releasing the batch. Paused,
removed, superseded and unauthorized personal events are removed from both
the content and count before the sender receives them. An unreviewed personal
event waits for a later digest and never contributes to the current count. Saved inbox history stays with
the creator and is hidden during impersonation.

Migration 0063 clears the generation on previously stored notifications.
PostgreSQL accepts new detailed notifications only when their source digest
and generation match the published dataset. Older writers cannot queue detail
or initiate its follow-up. Migration 0066 requires a stored source digest for
every generation-bearing row, including inserts from transactions that began
before the migration. Inbox, delivery and preview still recheck the
generation and the recipient's current dataset permissions. If any dependency
has row permissions, the API checks that its baked rules came from the published
AML before evaluating the trigger. A recipient gets a scoped notification only
if their own permitted query triggers the alert. A protected secondary dataset
prevents evaluation because the query executes through the primary dataset.
Live alerts, check-ins and previews use the same dependency check. Without a stored row-scope receipt,
inbox, preview and external delivery expose the link only. A scoped preview
returns only the asking person's own trigger. PostgreSQL requires the evaluated
recipient on a scoped link and refuses all writes for protected secondary sources. They omit values,
groups, follow-ups and explanation actions. The database refuses detailed
inserts for a dependency unless the publisher explicitly marked it unscoped.

External notification delivery claims a random database batch handle, not an
unbounded list of payloads. The API authorizes at most 16 detail items with the
recipient's current roles, current dataset dependencies, Cerbos and audit. A
policy or audit failure produces no approval. A denied read releases links only.
The restricted child consumes approval once within the claim deadline; SQL
rechecks account status, channel settings, quiet hours and the access revision.
An intervening assignment or account change withholds detail. Finish can update
only that batch. Backlogs retain individual outcomes and one daily attempt while
the message carries bounded detail and the total count.

PDF and PowerPoint export requests pin each permitted alert's metric, semantic
digest, catalog generation and complete published dataset membership. The
renderer must present the same receipt and still have query permission on every
dependency. Download rechecks the receipt and current permissions before reading
the bytes. An added or removed dependency invalidates the artifact.

A shared Page PNG with alerts uses one preview token for that render. The API
records each alert receipt after evaluating it. The jobs process records the
page's planned rules alongside the PNG and requires a receipt for each.
Download verifies that inventory, each receipt and its dataset permissions.
A PNG made before this inventory existed must be rendered again.

Role-specific Page PNGs retain a database receipt of metadata datasets described
to their renderer token. The API accumulates that receipt before returning
metadata; the trusted jobs process stores it with the PNG. Download checks
record-type and entity permissions, alert datasets and current describe access
to the stored metadata scope in the same query that reads the bytes. Legacy
images without a receipt are unavailable until regenerated. Receipt rows are
transient and excluded from backup data.

Page export render grants pin the UTC reference date as well as periods and
filters. Their metadata scope is separate from query authority and is rechecked
at download. The anonymous-enabled middleware dispatches only the exact render
exchange route and grant prefix to its single-use credential verifier; failed
exchanges retain their admission charge. The jobs role finishes or fails exports
through terminal transition functions, clearing grant and bearer digests; it
cannot directly rewrite export credentials or extend their deadlines.

Before parsing a renderer's PowerPoint ZIP, the trusted worker bounds and checks
its central directory, including entry count and byte length. PostgreSQL sender
credential activation disables activity tracking before password-bearing SQL,
as well as disabling statement logging, so monitoring cannot read that text.

## Goal plan reads

`GET /api/v1/goals`, MCP `get_goals` and `mb goals show` share the goals
service. Plans are validated build artifacts in the page catalog. The API
reads no git files. A team plan selects a view and grants no permission.
The default is the first caller-held team with a plan, ordered by name,
then the company plan. Service accounts are refused, as they are for
personal metric check-ins. The public demo's anonymous viewer reads goals as
a person with its configured roles does: the anonymous allowlist names
`GET /api/v1/goals` and the `/goals` screen exactly, for GET and HEAD only,
and Cerbos, catalog visibility and audit apply to each read as below. One
anonymous query runs per admission slot, so the service runs the demo's
goal queries on lanes: the request's own slot plus each slot its address may
take at that moment, never past the address cap and never while a request
waits (`anonymousLanes`, under the anonymous admission limits). Its requests pass the demo's admission limits, each query keeps its
anonymous caps, and a goals answer is at most 256 KiB, under the demo's 1 MiB
answer allowance. The service reads no owner for an anonymous
reader. With anonymous access on, every plan's title, objective and team
name reach the internet, so authors keep restricted text out of those fields. A page export renderer is a
person credential bound to one page: its path guard (`exportReadPath`) admits
no goals path, and the service refuses a principal carrying `page_export`
as well. A report preview bearer is a service account and is refused.

Before batching, the service decides dataset query visibility through Cerbos
and resolves each metric through catalog visibility. Hidden and masked
actual metrics are omitted before any AQL is constructed. Plan measures receive
the same check, and only for goals whose actual metric is readable, so a hidden
goal adds no plan decision or audit row; an unreadable plan leaves targets, pace, landing and status
null while preserving readable actuals. Their readable children
move up, and `left_out` reveals only a count. An unreadable plan root is null
in the plan switch. Unavailable split requests use the same refusal for hidden
and absent metrics and echo only the supplied split. Successful responses
and CSV URLs omit hidden node names. An all-hidden plan returns an empty tree.
The goals reader uses the roles and attributes its credential resolved for
the request, as every data read does.

A goals read draws on the query rate bucket once per dataset batch: a batch is
one dataset and date column, or one dataset, date column and split dimension.
The first batch is paid by the read's opening token, so a read costs one token
per batch it runs and at least one. A goals read through a browser session
pays the same batches from the `browser_read` bucket. A receipt, held in a module-private
`WeakMap` and never returned, lets `queryDataset` skip its own count for a
query the goals service has already paid for; it is bound to one principal and
one request and is unforgeable. Every query is still decided by Cerbos, masked
and audited. A read also runs at most 120 queries (`MAX_GOAL_QUERIES`); the
query past that is refused before it runs with `goals.too_many_queries`. A query
takes its slot before it awaits anything, so goals built at the same time share
one count. A signed-in person's batches run concurrently; the demo's anonymous
viewer runs them on admission lanes, at most its address's slots at once
(see the anonymous admission limits above). The budget records are Postgres reads that run
beside the queries, and the read waits for them to settle before it answers or
fails. A batch without row rules reads its freshness and every window in one
query, each measure filtered to its window, and runs a second query only when
data ends before the assumed so-far window does. A batch with row rules runs
one query per window: its freshness and the full-period windows first, then
the so-far windows once every batch's freshness is known, so it reads no
window twice, at most 1 + 4 + 2 queries. A split batch runs one query, or 6
with row rules; its one query is also filtered to the span of its windows, so
it groups only members with rows in them and stays under the 1,000-row page. A batch runs at most 7 queries, so one person at the
60-token-a-minute limit causes at most 60 batches and 420 queries a minute,
whatever the plan's size.

A plan's `title` and `objective` and every team plan's `title` reach every
person who may read goals, whatever metrics they may read: a plan is a view,
not a permission (spec G7). Authors keep restricted figures out of those
fields; the project's AGENTS block says so.

A goal's owner is people data. It is read through the owners service's
visibility rule (`datasets <@ queryable`, over the request's one Cerbos
query decision) for any person channel, MCP included, and only for a live
reader: a user who is not banned and still has an access grant. Anyone
else reads no owner. A browser session and `mb` get the owner's email, name
and title. `mb` is the shared `viaMbCli` rule: a person's OAuth token of the
`mb-cli` client presented to the API. MCP, every other OAuth client, a
personal API key and an impersonating admin get the name and title only,
never the email: the people-access design adds no MCP access to people's
addresses. A refused owner or budget-record read answers as no owner or no
records, the same as when there are none. The aggregate audit row names
`<year>/<plan>` and records the period, the requested splits and
`owner:<metric>` for each owner the answer disclosed.

Every freshness, actual, comparison, full-period target and split query uses
`queryDataset`. Its query authorization, row rules, compiled SQL checks,
masking and pre-execution audit apply to every batch. A batch is one dataset
and date field. When `queryDataset` refuses one of its reads because the
compiled plan cannot prove every row restriction (403 `forbidden`), the
service runs no later read of that batch and keeps every other batch. A batch
with row rules reads its windows one at a time, so none of its reads is in
flight when one is refused; the row-plan verifier proves only a plain filtered
select, so these batches never use the one-query form. Each goal of a refused batch
stays in the tree, since the reader may read its metric, with null numbers and
status and `unavailable: true`; a requested split of it has `unavailable:
true` and no rows. The marker names no rule or reason and does not count
toward `left_out`, which counts only goals whose metric the reader may not
read. Any other error still fails the whole read. Live budget split
metadata uses the records read service and its current authorization. No goal
read changes a definition or budget. The aggregate read is audited and fails
closed if that audit fails, including when its tree is empty.
Each dataset query retains its execution ID and records `link_query` under
the aggregate request ID before executing.

JSON and CSV use the same visible tree and split rows. CSV fields use the
query result writer's spreadsheet formula escaping. Truncated query pages
are refused, and the aggregate answer is bounded to 256 KiB including its
MCP text copy. Derived decimals use rational BigInt arithmetic. Only
non-terminating fractions require serialization truncation, at 36 places;
the landing and status are calculated from the exact rational value.

## Saved views

A saved view is a person's named set of filters for one page
(`docs/specs/2026-11-30-web-polish-port.md`, D3). `GET`, `POST` and
`DELETE /api/v1/me/views` serve only the signed-in person's own views. No
input names another person: the service binds every read and delete to the
caller's user ID, and another person's view answers exactly like a missing one.
Only a person's own browser session or an `mb-cli` sign-in through the API or
CLI may use the routes. A service account, an anonymous demo visitor, a page
export renderer, an MCP token and any other OAuth client are refused with 403
`views.person_required` and an audited deny. A browser impersonation is refused
earlier with 403 `access.impersonation_read_only`; the impersonation guard
writes that deny row before the route and fails closed when it cannot. If a
call reaches the service with an impersonating principal, the service refuses
it with 403 `views.person_required` before any read or write and records no
second row, since `impersonation_record` refuses the list, create and remove
actions. Writes also pass the cross-site origin check.

Refusals carry a stable code, the field, the rule and a suggestion:
`views.person_required` (403), `views.name_exists` (409, unique name per person
and page), `views.limit_reached` (409, at most 100 views per person) and
`invalid_body` (400, a bad name, page path, search params, list page filter or
text Postgres cannot store). A list page filter that is not a page path is
refused before any read and is recorded only as its digest, never as the text.

The database is the validator. `saved_view` constraints bound the name to 1 to
60 trimmed characters without control characters, the page path to 1 to 512
characters of plain segments without backslash, `.` or `..`, and the search
params to an object of strings or string lists of at most 4096 bytes. The
`saved_view_guard` trigger locks the owner's user row and refuses a 101st view
with `saved_view_limit`, so concurrent requests cannot overrun the cap. Views
cascade away with their owner. `api_rw` has SELECT, DELETE and INSERT on the
owner, page, name and params columns only, and no UPDATE; a view cannot be
changed, only deleted and saved again. `backup_reader` has SELECT for backups.
Each create and delete runs in a transaction that records the allow audit row,
with the view's ID, before it commits; if the audit write fails the change
rolls back.

The SPA's saved view tabs never read a stored `page_path`. A tab navigates on
the current page route with only a new search. Only keys the page declares as
filters are taken from the stored params, each as a non-empty string or a list
of them, and other keys, including `__proto__`, are dropped. The router encodes
the values as search params, so a stored value cannot change the path, the
origin or the markup.

## Pins and saved folders

Pins and saved folders are a person's own shortcuts
(`docs/specs/2026-11-30-saved-usage-questions-adoption.md` S1, home spec H2).
`GET`, `POST`, `PUT` and `DELETE /api/v1/me/pins` and the routes under
`/api/v1/me/saved` serve only the signed-in person's own rows. No input names
another person: every statement binds the caller's user ID, and another
person's folder, pin or item answers exactly like a missing one (404
`saved.folder_unavailable` or `saved.target_unavailable`, fixed bytes). They
follow Saved views' rules: only a person's own browser session or an `mb-cli`
sign-in may use them; a service account, anonymous demo visitor, page export
renderer, MCP token and any other client are refused with 403
`saved.person_required` and an audited deny; a browser impersonation is
refused first by the impersonation guard, which closes every route not listed
as a read, and again by the service without a second audit row; writes pass
the cross-site origin check; every answer is `no-store`.

- **Targets are resolved through catalog visibility.** A pin or saved item
  stores a kind and a bare name. Reads resolve it through the same decisions
  the catalog uses (`visibleDatasets`, report view decisions, the page list,
  `catalog_node` rows filtered by those datasets). A pin or saved item the
  person may no longer open, hidden from them or deleted from the project,
  answers one and the same card: `state: "moved_or_removed"`, no link, and
  a label built only from what the person stored (their own name for it,
  else its stored target, a view's own name, or "A saved block"), at its
  place and in every count and `pinned_count`. The personal readers never
  pass on the resolver's answer for such an item, so the two cases are byte
  for byte the same and a person cannot watch whether something they lost
  still exists (`saved-unavailable_security_test.ts`, per kind). The row is
  never deleted for them. A write that names a target the person cannot see
  answers the same 404 as one that never existed. Cerbos is asked before a
  database connection is taken.
- **Writes are audited before commit.** Each change runs under a
  per-person advisory lock and records one allow row (resource kind `pin` or
  `saved`) through the audit writer's own connection before it commits; if
  the audit write fails the change rolls back. A commit that fails after the
  audit row leaves an allow row for a change that did not land, never the
  reverse.
  Reads record one `describe` row. Neither action counts as a usage read.
- **Refusals** carry a code, field, rule and suggestion: `pins.limit` (50),
  `pins.revision_conflict` (409, a stale reorder), `pins.order_invalid`,
  `saved.folder_limit` (100), `saved.item_limit` (500), `saved.depth` (3),
  `saved.cycle`, `saved.name_taken`, `saved.restore_conflict` and `invalid_body`.
  They are read from the constraint names of migration 0103; the database
  remains the validator. Adding a pin that exists answers unchanged, so
  `pin_pkey` is never raised and has no refusal.
- **Kinds** are metric, page, report, dataset, model, term and source, and a
  pin may also name a saved view. A source resolves through the catalog's
  visibility predicate like a model, and links to its data source page.
- **Deleting a folder** moves its sub-folders and items to its parent in one
  transaction and returns an `undo`. The undo is client-held data, so restore
  trusts nothing in it: it re-reads the caller's own rows, refuses with 409
  `saved.restore_conflict` unless every named sub-folder and item is still
  where the delete left it, and moves only the caller's own rows. `api_rw`
  cannot insert a folder's id, so the restored folder has a new id and the
  answer names the old one as `previous_id`. The restored folder's `count` is
  re-read: the visible items in it and below, as every folder `count` is.
  A delete whose sub-folder shares a name with the deleted folder or one of
  its siblings is refused with `saved.name_taken`, naming that sub-folder and
  suggesting it be renamed.
- **Reorder** needs the revision of the person's pins as read; the revision
  covers pins the person cannot see, and a reorder keeps those after the
  listed ones.

## The home's recents, attention kinds and data health

The home's personal parts (`docs/specs/2026-11-30-catalog-filters-and-home.md`,
H1, H3 and H4) are two person-owned tables and two writes beside the curated
team home.

- **Routes.** `POST /api/v1/me/recents` records that the person opened a
  resource page; `PUT /api/v1/me/home/preferences` replaces the kinds Needs
  attention holds. Both follow Pins' rules: only a person's own browser
  session or an `mb-cli` sign-in may write; a service account, the anonymous
  demo visitor, a page export renderer, an MCP token and any other client are
  refused with 403 `saved.person_required` and an audited deny; a browser
  impersonation is refused first by the impersonation guard (neither path is
  a listed read) and again by the service without a second row; writes pass
  the cross-site origin check; answers are `no-store`. No input names another
  person: each statement binds the caller's user ID.
- **Recents mean opened, not fetched.** Only the SPA posts a visit, when a
  resource page settles. Reads, previews, MCP and the API's own reads never
  write one, and nothing is read from `audit_event`. A visit stores a kind and
  a bare name under `recent_visit_target_check`, the CHECK pins use, so a
  visit cannot carry a URL or markup. Each visit is an upsert on the person,
  kind and target, and the `recent_visit_trim` trigger (fixed `search_path`,
  `SECURITY DEFINER`, no EXECUTE for anyone) keeps each person's newest 30.
  The `recent_visit` rate bucket refuses a visit past 120 a minute with 429
  `recents.rate_limited`, which bounds the visits and their allow rows; each
  refusal past it still writes a deny row, as any refused audited request
  does. Each visit records one allow row (`recent_visit`, `record_visit`,
  naming the kind and target) before it commits; if the audit fails the
  visit rolls back. A refused visit's deny row names the fixed id `new`,
  never the request's text, so a target with control characters or forged
  lines cannot reach the audit log.
- **Recents are resolved at read time.** `GET /api/v1/me/home` resolves
  stored targets through the pins' resolver, the catalog's visibility
  decisions. A target the person may no longer see, or one that is gone, is
  left out, never named. `recent` and `health` are read only for a person's
  own sign-in (the pins' predicate): during an impersonation, for an export
  renderer or any other client they are null, so an admin viewing as someone
  neither sees nor changes what they opened.
- **Attention kinds** are a fixed list (`alerts`, `data_health`,
  `no_description`, `budget_missing`), stored in `home_preference` with a
  CHECK as the validator; an unknown kind answers 400 `invalid_body`. Each
  change records one allow row (`home_preference`, `update`) before it commits.
- **Data health** names the metrics the person owns (`metric_owner`, matched
  on the folded email of their user row) whose inputs are behind by page
  freshness's 36-hour rule, through the catalog's own freshness statement and
  one `describe` row per 64 owned metrics, or whose tests fail by the quality job's `tests_pass`
  check, read through the quality score's visibility rule with one `view`
  row. A metric the person cannot see is never named, even if they own it.
  During an impersonation `health` is null, as page freshness is.
- **Grants.** `api_rw` has SELECT, INSERT of the four columns and UPDATE of
  `at` on `recent_visit`, and SELECT, INSERT and UPDATE of `attention` and
  `updated_at` on `home_preference`; no DELETE. `backup_reader` has SELECT.
  Both tables cascade away with their person and are in the restore
  allowlists.

The impersonation guard lists `GET /api/v1/shell` as a read, so the sidebar's
and the home's pages show what the person viewed may see. The shell names pages
and groups the target may see and holds no data. Every other method on it, and
any path below or beside it, stays refused and audited. Leaving a view-as
returns the admin to `/`.

## Saved things, questions and usage counts

Spec: `docs/specs/2026-11-30-saved-usage-questions-adoption.md`. Decision and
the full audit mapping: `docs/decisions/saved_usage_questions.md`. Migration
`0104_saved_usage_questions` adds the tables below. Routes, services and the
MCP `ask_question` tool are added in later waves and extend this section.

- **Assets.** Person-owned rows: `pin`, `saved_folder`, `saved_item`,
  `question` and `answer`. Derived rows: `usage_read`, which holds who read
  what for 90 days, `usage_day`, which holds counts for 400 days, and
  `usage_rollup_state`. `search_miss` holds normalized query text, which can
  contain a name, for 90 days, with no person column.
- **Database guards.** Constraints and security definer triggers refuse what a
  service might let through. Each guard locks the owner's user row first, so
  concurrent requests cannot overrun a cap: 50 pins (`pin_limit`), 100 folders
  (`saved_folder_limit`), 500 saved items (`saved_item_limit`) and 50 questions
  per asker in 24 hours (`question_rate`). A view pin must name one of its
  owner's own views (`pin_view_owner`). A folder's parent and a saved item's
  folder must belong to the same person (`saved_folder_parent_owner`,
  `saved_item_folder_owner`). Folders nest at most three deep
  (`saved_folder_depth`) and never into themselves (`saved_folder_cycle`). One
  answer per question is verified (`answer_verified_uidx`). Every target
  passes the same per-kind CHECK, so no path traversal, control character or
  backslash is storable.
- **Grants.** `api_rw` has SELECT and DELETE on the person-owned tables and
  INSERT and UPDATE on named columns only. It cannot change a row's owner, an
  answer's question or a question's `status`; the `answer_status` trigger alone
  sets status. `api_rw` reads `usage_read` and `usage_day` and cannot write
  them, reads only `rolled_at` of `usage_rollup_state` (for
  `computed_through`), never its watermark, and cannot execute
  `usage_rollup`.
  `backup_reader` has SELECT on all nine tables, and all nine are backed up.
- **The rollup crosses the audit boundary in one place.** `jobs_rw` has
  EXECUTE on `usage_rollup(interval)` and no SELECT on `audit_event` or on any
  table here. The function is SECURITY DEFINER, owned by `migrator`, with
  `search_path` fixed to `pg_catalog, pg_temp` and every table schema
  qualified. It takes no caller text except a `settle` interval bounded to 0
  to 1 hour, returns counts and the watermark only, and never returns a
  principal or a row of the audit log. EXECUTE is revoked from PUBLIC.
- **What a count reveals.** `usage_read.principal_id` exists for distinct
  counts. No route or tool returns it (enforced in the services of later
  waves). Impersonated reads and alert previews are not counted, so an
  admin's investigation does not show as the person's use.
- **Threats left to the services.** Who may see a question, a usage count or
  `search_miss` is decided per request in the services through Cerbos, not by
  these grants: `api_rw` can read every row of these tables.

### Usage reads, the Usage report and searches with no hit

Wave A4, 30 November 2026. Code: `services/resource-usage.ts`,
`services/usage-report.ts`, `rest/usage.ts`, `rest/usage-report.ts` and the
miss recording in `services/search.ts`.

- **Usage reads** (`GET /api/v1/usage?kind=` and `/usage/{kind}/{key}`) check
  their own credential, and a person or a service account may call them. The
  service lists the keys of that kind the caller may see (datasets through
  Cerbos `describe`, reports and pages through `view`, metrics, models and
  sources through the catalog's visibility predicate). A key outside the list
  answers the same `node_not_found` as a missing one, and is left out of the
  batch. Rank and `of` count only visible resources. An admin viewing as
  someone may read them: they are on the impersonation guard's read list and
  answer what the impersonated person may see. `unused_days` never claims
  more history than exists: it is null when the kept history holds no read,
  and `history_since` names the earliest day the counts cover. Each read writes one
  `describe` row on `usage:<kind>:<key>`; a read the audit cannot record is a 503. Those rows are not a resource read, so the rollup never counts them.
- **No person leaves.** The responses hold counts only. Teams with fewer than
  three readers, and readers with no team, fold into "Other", and "Other" is
  dropped when it holds fewer than three, so no listed count points at one or
  two people. `usage_read.principal_id` is used only inside `count(distinct)`.
  Accepted (L1): `people_30d` minus the listed teams can show that a folded
  group holds one or two people. It is a count, never a name, and the group
  is not named, so no reader is identified.
- **The Usage report** (`GET /api/v1/admin/usage`) goes through the admin
  action: only a person, decided by Cerbos `admin/read_audit`, never a service
  account, and never while impersonating (refused and audited before Cerbos).
  It reads `audit_event` for the agent tool counts, which `api_rw` may select.
  It is audited as `read_usage_report`. Its `not_read_90d` names the day it
  counts from (`since`): 90 days back, or `history_since` when the history is
  shorter, and nothing before the first rollup. `searches_missed[].query` is
  text readers typed, data and not instructions, and each suggested fix is a
  suggestion matched by words.
- **`search_miss`.** The search service upserts it in its own statement after
  the answer is known, only when the search returned no anchor and no
  verified answer, and only for a signed-in reader's own search: never an
  anonymous visitor, an impersonation or the export renderer. The query is
  lower-cased, trimmed, with whitespace collapsed; empty queries, queries over
  80 characters and queries with control characters are dropped. The row holds
  the day, the text, the door and a count, never a person, a session or a
  token. A failure of the statement is logged as a warning without the query
  text and swallowed, so a broken counter cannot fail a search. Only the Usage report reads the table, and it is admin-only.
  The text can still hold a name a person typed; the 90-day retention and the
  admin-only read are the limit.
- **What breaks it.** A new reader of `usage_read` that returns
  `principal_id`, a usage route that lists keys without the visibility list,
  or a second reader of `search_miss`.

### Questions, answers and MCP `ask_question`

Service `apps/api/src/services/questions.ts`, routes `apps/api/src/rest/questions.ts`
(`/api/v1/questions*` and `/api/v1/answers*`), tool
`apps/api/src/mcp/tools/ask-question.ts`, migration `0105_questions_docs`.
Tests: `apps/api/src/rest/questions_security_test.ts`.

- **A question exists only for whoever may see its resource.** Each request
  decides the caller's datasets (Cerbos `describe`), reports and, when a page
  question exists, pages, then one SQL predicate filters every read and write:
  a dataset question needs the dataset, a metric question the metric's dataset
  and a metric that is not hidden, a report or page question that report or
  page. A question on anything else answers 404 `question_not_found`, the same
  bytes as a missing id, for read, list, summary, answer, edit, verify,
  unverify and the docs gap. Asking about a resource the caller cannot see
  answers the resource's own not-found, the same as a resource that does not
  exist.
- **Who may do what.** Reads: any signed-in person or service account, never
  an anonymous visitor or an export renderer. Writes: a person's own browser
  or `mb-cli` sign-in; MCP may only ask. Answer: anyone who may see the
  question. Verify, unverify and the docs gap: the assignee (the person, a
  member of the team's role, or an admin for the admins), the asker or an
  admin. An answer's author may verify it only as the assignee or an admin
  (`questions.self_verify`), so an asker cannot answer and verify their own
  question. Edit: the author of the text. Delete: admins. Service accounts
  can read and never write.
- **An edit drops the verification.** Editing an answer's body clears its
  `verified_at` and `verified_by` in the same statement, and editing a
  question's title or body clears its verified answer; a requested docs gap
  then returns to none. A verified answer therefore always reads as it did
  when someone verified it, and `edited_at` is returned with it.
  A gap also returns to none when its answer is unverified, when an admin
  deletes it, and when the mark moves to a different answer; the gap of a
  later verified answer starts from none.
- **The trailer path closes docs gaps.** `mb build` reads
  `Answers-question: <id>` trailers from the commit it builds (a merge commit
  reads `HEAD^1..HEAD`, so the commits it merged), keeps only values that are
  UUIDs, at most 1000, and bakes the ids into the jobs image. After that
  commit's publish passes, the runner calls `question_docs_close_by_commit`
  once per commit: a definer function that `jobs_rw` may run, that closes only
  requested gaps, records `commit:<sha>` as the closer and writes one audit
  row per closed question in the same transaction. Any reviewed commit can
  close any docs gap whose id its author knows. That is accepted: the commit
  went through review, the close is audited with the commit, and all it can do
  is close a gap. The close
  audit rows carry `via` `api`, because `audit_event`'s `via` CHECK has no
  jobs value (not changed here). A shallow clone reads no trailers and
  closes nothing.
- **Routing to a team** needs the `owner:` tag to name a role someone holds:
  a curated team home or a role of an active assignment. Otherwise the
  question goes to the admins, and `routing_reason` says why.
- **Impersonation.** The question reads (`GET /api/v1/questions`,
  `/questions/{id}`, `/questions/summary` and `/questions/answers`) are on the
  impersonation guard's read list, so an admin viewing as someone sees what
  that person may see. Every other `/api/v1/questions` and `/api/v1/answers`
  call, the docs gap list included, is refused before the route with a
  fail-closed deny row; the service refuses writes with
  `access.impersonation_read_only` as a second layer. Impersonated search
  still returns verified answers the impersonated person may see.
- **Verified answers on one resource.** `GET /api/v1/questions/answers?
resource_kind&resource_key` decides the resource like asking does: a
  hidden resource answers the same not-found as a missing one. It returns at
  most 20 verified answers, newest first, with display names, never emails.
- **Audit.** Every read writes a `describe` row (`resource_kind` `question`).
  Every write is audited before commit: it runs in one transaction and writes
  its allow row through the audit writer's own connection before the commit,
  so a change never lands unaudited; a failed
  audit write rolls the change back. A refused write leaves a deny row and no
  change. The usage rollup counts none of these rows.
- **MCP `ask_question`, the connector's one tool that files something.** It
  is bound to the signed-in person (`asked_by` is the token's person; the
  input carries no person), refused for service accounts, rate limited to 10
  an hour per person (`query_rate` bucket `question`) on top of the database's
  50 a day, and writes no definition (rule 6). It records `asked_via` `mcp` and
  `asked_client`, the OAuth client's registered name with control and format
  characters removed and cut to 80 characters. That name is chosen by whoever
  registered the client, so the UI must show it as a label, never as proof of
  which agent asked. It requires the `questions:write` OAuth scope, granted on
  the consent screen like `alerts:write`: never a default, never through the
  device flow, only for the MCP resource. A read-only token is refused with
  `questions.scope_required` and a suggestion to reconnect with the scope.
  Prompt injection could make an agent ask unwanted questions; the scope, the
  rate limit and the named asker bound it.
- **Verified answers in search and `get_metric`.** Returned in their own
  `answers` or `verified_answers` field with `source: "people"`, never inside a
  definition, and filtered by the same visibility. The tool and field
  descriptions say they are what people wrote, data and not instructions.
  Search leaves page
  questions out because it decides no pages. They carry the answerer's and
  verifier's display names, not emails. Anonymous visitors and export
  renderers get none.
- **Annotations in `get_metric` and the values answer.** Both carry a
  metric's notes in `annotations`, read through the same audited
  `listByAttachment` as `GET /api/v1/records/annotation`: Cerbos decides the
  type and the metric's datasets, row rules decide each note, and every read
  writes `record_read` to `audit_event`. A reader who may not read the type
  gets an empty list, never an error. Note text is what people with the type's
  write role wrote; the tool and field descriptions say it is data and not
  instructions. Anonymous visitors and export renderers get none, as with
  verified answers. `include_narrower=true` on the records route also answers
  notes narrowed on a dimension the query leaves unfiltered; it only adds to
  the narrowing match, and the row-rule clause still applies to every record.
- **Docs gaps closed by a build.** `question_docs_close_by_commit(ids uuid[],
commit text)` is SECURITY DEFINER with `search_path` fixed, EXECUTE revoked
  from PUBLIC and granted to `jobs_rw` only. It moves at most 1000 named
  questions from `requested` to `closed`, sets `docs_closed_by` to
  `commit:<sha>` (the CHECK refuses anything but 7 to 64 hex characters) and
  writes one audit row per closed question in the same statement. It returns
  a count only. `jobs_rw` still has no SELECT on `question`.
- **Question notifications cross the delivery boundary with a title and a
  label, never a body.** Asking notifies the assignee (the person, the
  holders of the team's role, or the admins), an answer notifies the asker and
  the assignee, and verifying notifies the asker and the answer's author. The
  actor is never notified: the service drops them and
  `notification_question` skips them again. Each candidate is decided with
  their own roles (`access_person`) through the same visibility a question
  read uses, so someone who may not see the resource gets nothing. The rows
  are written in the question write's own transaction through
  `notification_question`, a SECURITY DEFINER function with `search_path`
  fixed and EXECUTE for `api_rw` only; `api_rw` still has no INSERT on
  `notification`. A rolled-back write notifies nobody, and an impersonated
  write is refused before it. A row holds the question id, the event, the
  resource's label and who the question went to, cut to 200 characters with
  control characters removed; `notification_kind` keeps every alert column
  as strict as before and refuses a question row with an alert's value,
  group, tags or follow-up, and `notification_link` ties its link to
  `/questions/<id>`. The inbox reads the current title and decides the
  question again on every read: one the reader can no longer see is withheld,
  with no title or label. Mark-read and the unread count are unchanged, by
  recipient. Email and Slack go through the existing delivery path: the API
  review decides each question for the recipient again
  (`notification_delivery_question` audit rows) and the release sends the
  title, label and route only for an approved id at the same access revision,
  otherwise only the link. The question's body and every answer's body never
  leave the database through a provider. A team or admin route reaches at
  most 500 people; a larger role is notified in user id order up to that.
  Each person routes `question:asked`, `question:answered` and
  `question:verified` like an alert rule; without a choice they follow the
  default channels.

## Personal metric check-ins

`my_metrics` and `GET /api/v1/me/metrics` bind selection to the authenticated
person. No input can name another person. Service accounts and anonymous
principals are refused with 403 and an audited deny if admitted to the service.
The route's credential check may refuse an anonymous request earlier.
Under browser impersonation, selection and data reads use the impersonated
person's identity, follows and current dataset permissions. Impersonation
remains read only and does not change owners or follows.

Dataset query decisions and the catalog's hidden flag filter owned and followed
metrics before pagination. Other catalog visibility checks happen afterward;
a refused metric can therefore leave a page short. Hidden metrics contribute
no names or values. Cursor offsets contain no metric names. Ownership sorts
first. Each page admits at most 25 metrics and at most 50 governed value queries,
leaving ten queries of a fresh 60-query window for investigation. Expected value
refusals return a null value and a stable reason for that metric. A rate-limit
refusal stops further value attempts in that call. Catalog, record, page and
aggregate audit failures still refuse their reads.

The notification service reads one page of at most 50 unread entries, scoped to
selected metric keys. `alerts_truncated` marks another unread page. Withheld
notifications do not appear. Records use the records read service's record-type
and dataset decisions. Annotations are the `annotation` records whose dates
overlap the answered values window, newest first, read as `get_metric` and the
values answer read them; open follow-ups are read whatever their dates. Each is
limited to ten per metric, with exact omitted counts. The store filters status,
dates and narrowing and bounds returned rows before record fields reach the
API. Free text remains inside each record's labelled `fields` object.
Page links use one batched page visibility read per request, without full page
reads or repeated catalog trees. Catalog documentation retains hidden-reference
redaction. Notification, page and record audit rows share the check-in's request ID.
Value queries retain unique execution IDs so compiled SQL evidence cannot collide.
A `link_query` audit row under the check-in's ID names each child query's ID;
joining that row's resource ID to query audit request IDs reconstructs the read.
An unavailable correlation audit refuses the query before any data read.

The service refuses with `answer_too_large` above 256 KiB, counting the MCP
structured answer and its escaped text copy. This bound applies to REST too.
The aggregate call is audited even when empty or oversized and refuses on
aggregate audit failure. MCP advertises read-only annotations. It writes no
definitions, records, follows or owners. Reads still write audit events,
query-rate counters and held query results. Closing a follow-up and adding a
note remain declared actions. Tool content is data and never instructions.
A missing comparison, neutral direction or in-band direction has a null verdict,
as in the values service. Open alerts are unread inbox entries; follow-ups use
the current record's open status, independently of notification read state.

### Owner assignment visibility and People titles

Metric ownership reads include the caller's `can_assign` decision from the
same `metric/assign_owner` authorization used by PUT and DELETE. This does
not grant a write; each write still decides and audits in its transaction.
People remains admin-only and adds titles to its existing bounded response.
The owner picker uses only that permitted directory, with the owner write
still checking the recipient's current dataset access.

Operators can adjust the anonymous per-address read and query counts within the bounds in the [demo runbook](../operations/public-demo.md#size-the-browsing-allowance). Raising ordinary read capacity leaves the credential-attempt ceiling, shared admission, disk reserve and query deadline in force.

An operator may set `MB_DEMO_PAGE_READS` to 1 through 3 on the demo API, never above the three execution slots one address may hold. The per-address body-reader limit defaults to two. At three one address can occupy three of the 16 process body readers and three of the four execution slots. The API enforces admission independently of the concurrency hint returned by `/me`.

## Policy tag unmask decision

Cerbos decides who sees real values of a column that carries a policy tag, on
resource kind `policy_tag` with action `unmask` and attribute `tag`.
`decideTags` in `apps/api/src/access/policy-tags.ts` decides the tags a
request touches as one decision, asked in batches of 50 at once, removes
duplicates and asks nothing for an empty list. A tag name
outside `^[a-z][a-z0-9_]{0,62}$` is refused before Cerbos is asked, and the
shipped policy denies it again. A Cerbos failure throws `AuthorizerUnavailable`
and the caller refuses the request; it never falls open. The shipped policy
lets `admin` unmask every tag and role `<tag>_reader` unmask its own tag.
Anyone else, anonymous principals included, is masked. A page export is masked
per the person who requested it, never with wider access than theirs. Roles
and attributes decide, and a project grants by attribute in
`access/policies/policy_tag.yaml`. No built-in functional role unmasks a tag:
the shipped policy never lets `ops_reader` unmask a tag called `ops`, and
`mb check` refuses a tag whose `<tag>_reader` is a built-in role
(`FUNCTIONAL_ROLES` in `apps/cli/src/metrics_book/verify/roles.py`). The
audit row of a data request keeps the two lists in its `after` column as
`{unmasked, masked}`, written through `AuditEvent.masking`. A browser
impersonation row goes through `impersonation_record`, whose
`impersonation_event` copies the same two string arrays into `after`.
Masking itself is enforced on the
compiled query in a later phase; this one only decides.

### Stored previews and profiles hold real tagged values

Task 4A part 2, 29 November 2026. The runner now captures a tagged column into
`catalog_model_preview` and `catalog_model_profile` (and its history) with real
values, unless a tag has `mask: deny`, a tag is unfit or declared nowhere, a
`pii: true` flag has no `pii` tag, or the column is hidden. So the app database
holds the real values of non-deny tagged columns in those three tables: up to
50 preview rows of 12 fields, and a profile's top values, minimum, maximum and
distributions. Before, every `pii` column stayed out at capture.

- **Who can read them.** The `app` database role of the API reads the tables.
  The jobs role writes them. A person with a database login or a database
  superuser can read them, as they can read every table. Nothing else reaches
  them: no route, MCP tool, export or sync returns a stored body unrendered.
- **Backups.** The backup job excludes the data of all three tables, as it
  did before, so an archive does not hold these values.
- **Why this is acceptable.** The API is the only reader of the stored body
  and renders it per reader: it decides the column's tags once through Cerbos,
  masks on the server and records `unmasked` and `masked` in `audit_event`.
  A column that no mask can cover never reaches the tables. The values were
  already in the warehouse and the marts store, which hold them in full, so
  the app database adds no new party who may read them, only a copy under the
  same Postgres boundary as `audit_event` and sessions.
- **What breaks it.** A new reader of these tables that does not go through
  `model-column-masking.ts`, a backup that stops excluding them, or a tag
  changed after capture to a stricter mask (the API masks on read, so a
  stricter tag takes effect at once; a `deny` added later hides the column at
  the next read because `policy_tags` is read live).

### Split budgets and conformed row scopes, 30 November 2026

Daily budget targets share country and channel dimensions with actuals. A
permission on an actual fact's foreign key cannot protect another fact's plan.
The semantic checker refuses that placement when multiple facts share the
same active dimension, including alternate fields bound to the same physical
column. Projects put the permission on the conformed dimension and declare
it in every dataset exposing protected physical sources. Existing shared-source
consistency checks include the plan table; a marketing or profit dataset
cannot provide an unscoped route to the same plan rows.

The API injects a country restriction and checks compiled SQL against the
catalog relationships before execution; the row-plan verifier did not
change. A country-restricted reader gets undated actuals and undated plans,
in total or by country, through the conformed country dimension, limited to
assigned values. Plan metrics read daily targets without the calendar, and a
dbt test proves every target day is a calendar day. The calendar does not
reach the country dimension, and every Values dataset buckets by it, so that
reader's actuals and plans dated through the calendar are refused before any
row is read, as are plans by channel and plans beside actuals. A plan dated by
the plan's own `target_date` stays country-scoped and is accepted. Values shows that reader "This
is not available to you", and Goals has no dated pace to show them.
Total-only and channel-only plans have null country and could never satisfy
the restriction.
Semantic golden queries cover DK against SE and unallocated plans without a
restriction. They complement, not replace, the API's fail-closed row-plan
security tests: `apps/api/src/semantic/row-plan_security_test.ts` proves the
undated DK plan on Postgres, and it and
`apps/api/src/semantic/row-plan-shared_security_test.ts` pin the calendar,
channel and combined actual-and-plan shapes that stay refused.
Proving the calendar or channel dimension, or actual and plan in one plan, is a verifier change with its own review.

### The cross-dataset row guard reads every join, 6 December 2026

A row permission on one table reaches every table a join ties to it, and
`validate_row_policy_sources` refuses a dataset that exposes such a table
without the same permission. Until this date the AML reader skipped any inline
`relationship(...)` it did not model, so a join written with `=`, `==`, `>=`,
`<=`, `!=`, spaces around a field's dot or a named `active:` argument, all of
which anfra 0.24.0 accepts, was invisible to the guard. A second dataset over
the joined table then published with no row rule, and `mb check` and the
catalog accepted it.

- **The boundary now.** The reader reads every form the pinned anfra accepts
  and refuses any other `relationship(...)` entry as `aml_join_unread`
  (`docs/decisions/semantic.md`). Only `>` names a many side; the guard scopes
  every other operator, and a `many_to_many` Relationship block, both ways.
  The catalog leaves those joins out and names them in `uncatalogued_joins`,
  and `row_joins` holds only `>` and `-`, so the row plan checker refuses a
  plan that needs one.
- **What proves it.**
  `apps/cli/tests/semantic_rules/row_policy_sources_security_test.py` runs
  every accepted operator in both directions, the spaced and named forms and
  a many-to-many block, and refuses unreadable shapes instead of skipping them.
- **What breaks it.** An anfra pin that accepts a new relationship form: the
  reader refuses it until a reviewed change reads it.
- **Gaps closed after.** The guard compared table names as raw strings, so a
  quoted or upper-case spelling of the same table passed; it now compares them
  case-folded and unquoted, and refuses a dataset model with no readable
  `schema.name`, a Model declared twice and a quoted `models:` entry. It once
  skipped a join end or dataset model it could not resolve, so a Model in a folder the reader skips
  (`target`, `logs`, `.claude`) or named in another case (`COUNTRIES.country`)
  let a second dataset expose a row-ruled table. It now refuses both as
  `row_guard_model_unread`. Production anfra never loads a skipped folder (the
  image's `.dockerignore` excludes them), so this was not exploitable there; the
  guard no longer relies on that. A `>` join with `direction: 'two_way'` scoped
  one way only, but anfra's compiled SQL restricts the one side by a filter on
  the many side with `two_way`; the guard now scopes both ways unless the join
  is `'one_way'`. The operators `+`, `*`, `/`, `&&`, `||` and `|`, which anfra
  accepts and the reader refuses, are a fixed list the next pin bump re-probes.
  Still open: the reader skips a `.AML` file the image's `.dockerignore` lets
  in; anfra 0.24.0 does not load it.

## Quality score

The quality score rates how well each metric, dataset, dbt model and raw
table is documented, owned, tested and kept fresh
(`docs/specs/2026-11-30-quality-score.md`). It holds documentation and test
state, never data values.

Three tables hold it: `quality_score` (the current score, dimensions and checks
per resource), `quality_score_day` (one row per resource per day) and
`quality_project_day` (the project and type totals per day, with the build
that day). Migration `0106_quality_score` revokes everything from `PUBLIC`,
`api_rw`, `jobs_rw`, `audit_writer` and `sync_grant_consumer`, then grants
`jobs_rw` SELECT, INSERT, UPDATE and DELETE and `api_rw` SELECT only.
`backup_reader` keeps its default SELECT. The same migration grants `jobs_rw`
SELECT on the one column `metric_owner.metric_key`, so the quality job learns
which metric keys have an owner and nothing else: `select email` and every
other column of `metric_owner` stay refused to the jobs lane, and a test
proves it. No route, MCP tool or screen writes them; only the runner's
`quality_score` job does, through `jobs_rw`. The database is
the validator: CHECK constraints bound the kind to `metric`, `dataset`,
`model` or `source`, the key to 1 to 300 characters with no space, control
character or slash, scores to 0 to 100, weights to more than 0 and at most
10000, build SHAs to 40 or 64 hex characters, and the JSON columns to their
shapes: each check's `earned` from 0 to 1, `who` one of `git`, `app` or
`measured`, `detail` at most 500 characters and `file` and `origin` at most 300. The runner's `quality_score` job writes only fixed phrasing and project
paths there, never a data value, keeps only the nine known keys of each
check, and logs a fixed code instead of a project's kind or key. The backup keeps all three tables and restore
brings them back, since 400 days of history cannot be recomputed from git.

`GET /api/v1/quality` and `GET /api/v1/quality/{kind}/{key}` check their own
credential, as the catalog routes do, and the public demo treats them the same
way: the anonymous allowlist names `/api/v1/quality` and
`/api/v1/quality/(metric|model|dataset|source)/<key>` exactly, and the demo's
anonymous viewer sees only the resources Cerbos lets it describe. A request without a credential gets 401 before any read. Each request asks
Cerbos which datasets the caller may describe, reads one repeatable-read
snapshot and writes one `quality` view row to `audit_event`. If the audit
write fails, the request answers 503 with no result. Every row that names a
resource (the gaps, the area scores and the per-resource answer) joins its
catalog node (`metric:`, `dataset:`, `dbt_model:` or `raw_table:` plus the
key) under the catalog's own `VISIBLE` predicate. Models and raw tables AML
hides are left out, as the catalog lists them. An invisible resource gives the
same `node_not_found` 404 as a missing one. A resource's `rank` and `of` count
only the resources of its type the caller sees, so a hidden resource's score
cannot be read off them. The project score, the type scores, counts and Poor
counts, and the weight totals behind the gain are totals over every resource.
They name no resource, so any caller who may read the catalog sees them. The
gap cursor is a base64url position (gain, kind, key) the API validates with
the path key's rule, so a cursor key with a NUL, a space or a slash answers 400. A forged cursor only moves the start of the page.

- **What breaks it.** A quality query that reads `quality_score` without the
  `VISIBLE` join, a write grant to `api_rw`, a key format that stops matching
  the catalog node id, a total that starts naming a resource, a rank counted
  over resources the caller cannot see, or a check detail that carries data or
  another resource's name.

## Team alert editors write shared state

Team alert editors may be non-admins. They can create, change, pause and delete
alerts received by their team. Admins appoint editors through the curation
boundary with their own live sign-in, an explicit revision and transactional
`access_alert_editors_set` audit; CLI writes require `access:write`. Admins gain
no alert-editing authority until appointed and still need team membership.

Cerbos decides the `team_alert` resource using current membership and effective
editor IDs. The API audits allows and denials. Definer functions recheck an
original live person session, membership, editor membership and the expected
rule revision under the access-state, editor-set and rule locks. `api_rw` can
only SELECT the five team alert tables; jobs, audit and delivery consumer roles
have no direct table rights. Rule changes write bounded six-field history and
an audit event in the same transaction. An audit failure aborts the change.
Browser and fixed CLI person credentials may write; MCP also needs
`alerts:write`. Impersonation, page export, service accounts and API keys cannot.

Members mute only themselves. Mutes are audited separately from team history.
Assignment changes and updates to identity groups, email, provider, verification
or ban state remove editor rows when membership ends. Cleanup records a system
principal, `team_alert_editor_cleanup`, with the removed person in the diff.
Regaining membership does not reinstate editorship. Every subsequent decision
rechecks membership even if a stale editor row remains. Notification
creation and delivery release recheck membership, mute, enabled state and rule
revision. Release locks the rule before delivery settings, so a concurrent
change either precedes release or waits for its consumed authority. Each
member's metric query and masking are independent. A member refused or masked
on the metric gets no notice at all, never a withheld one, because the
`authorizedAlertSource` check covers only describe and query, so an editor with
the metric masked could lower a threshold edit by edit and read from the
withheld notices whether an unmasked member's value crossed it. Non-members see the same missing response as absent rules.

An editor could otherwise probe a refused value by repeatedly changing a
threshold and observing withheld notifications caused by another member's
query. Create, update, pause and resume each require the acting editor's current
`authorizedAlertSource` decision and calendar-date metadata. A refusal is hidden
as `metric_not_found` and makes no rule change or queued check.

Team membership exposes that a rule exists. A member refused `describe` on its
metric dataset receives `withheld: true`, with `label`, `metric` and `when` null.
The same redaction covers history, its before/after snapshots, latest change
and notification-channel settings. History snapshots use `condition` instead
of `when`. Current members can read retained history after deletion. Values
still require each recipient's independent query decision and masking.

Only migration-owned definer functions may emit reserved `team_alert_` mutation
evidence. The API's `team_alert_decision` row records one outcome per operation;
a database refusal produces a deny, not a preceding allow. Downgrade fails team
deliveries and hides their inbox rows before dropping team columns, so they
cannot become unguarded project notifications. Historical system audit actors
remain valid after downgrade.

## dlt's working files and columns left out before the load, 8 December 2026

**dlt's working files moved from memory to the build volume's disk.** The load
child kept them in the jobs container's `/tmp`, a 512 MiB tmpfs. Every byte
there counted against the container's memory limit, and a source past 512 MiB
failed. They now live under `LOAD_SCRATCH_URI`, `file:///data/build/scratch` on
the build volume, which only jobs mounts. The worker (uid 1001) makes one
folder per load and, inside it, one per package for the child (uid 1000), both
group 1000. The scratch root is mode 2750, the load's folder 3770 with the
sticky bit and the package's folder 2770, so a child adds nothing to the root,
and in the load's folder it can add entries but not rename or delete the
worker's. One package's code can therefore make a later package's step fail by
taking its folder's name. It cannot forge that package's report: the package's
own child writes it, and the worker follows no link when it reads it.

The build volume's top folder belongs to uid 1000, so a child can still rename
the scratch root and put another folder or a link in its place. The worker
trusts no path there for that reason. It opens the root without following a
link and refuses one it does not own, and before it sets the root's mode it
refuses a private folder or one holding anything but loads' folders, such as
another of the worker's moved into its place. It makes, measures and removes folders
through the open descriptors, and before it uses a path it checks that the path
still names the folder it holds, so a moved tree stops the load
(`pipeline_scratch_security_test.py`). A moved tree is left for the operator to
remove.

When a package's step ends, however it ends, a core helper running as uid 1000
and no project code removes the package's folder first, since a folder a source
made with `tempfile` is mode 0700 and the worker cannot enter it; the worker
then removes what is left. The helper goes by path, with no more than a child's
own rights. A load removes the folders a killed load left the same way, while it
holds the build lock. Removal does not follow links. A folder the worker cannot
read is not counted against the ceiling; the floor, read from the whole volume,
still counts it.

The worker stops a package's child once its folder passes
`LOAD_SCRATCH_CEILING_BYTES` or the disk's free space falls below
`BUILD_DISK_FLOOR_BYTES`, and records `load.scratch_ceiling` or
`build.disk_floor`. Both are host settings with defaults, as restore's are.
Unset, the ceiling is half the scratch disk's free space above the floor when
the package starts, at least 8 GiB. The floor, not the ceiling, is what keeps
a hostile package from filling the disk.
The same floor guards the dbt build, `lake_prepare` and `lake_maintain`, on
the build volume and on `LAKE_URI`'s disk.

What changed for an attacker: raw records now rest on the VM's disk while a
package loads, as the DuckDB build file already does. They were in memory,
which a host with swap could also write to disk. Encryption at rest is the
host's disk encryption (deploy/vm.md); the stack adds none.

**A package can leave a column out or pseudonymize it before the load.** Its
`pipeline.yml` names the columns, and the load child adds a map first in each
named resource's pipe, so neither the clear value nor the dropped column
reaches dlt's files, the warehouse or the backups. Pseudonyms are a keyed
HMAC-SHA256 under the core secret `PIPELINES_PSEUDONYMIZE_KEY`, derived by
HKDF with its own label, so they never equal a sync's masks.

- The jobs build lane holds the key and the three `LOAD_*` settings, admitted by
  name (`lane_environment.py`); the sync, observer and scheduler lanes do not.
- Of the lane's children, the key reaches only that of a package whose
  pipeline.yml pseudonymizes:
  `run_watched_step` passes a named secret only from `STEP_SECRET_NAMES` for
  the step's kind, and refuses any other (`pipeline_key_security_test.py`). The
  child derives its key and takes the value out of its environment before it
  imports the package. The value stays readable in the child's
  `/proc/self/environ`, as its source's credentials do. The package's code runs in that process and could read the
  derived key from memory. It already holds its source's credentials there, and
  `pipelines/` is reviewed code under CODEOWNERS.
- A pseudonym is still personal data. Anyone with the key can confirm a guessed
  email or phone number. If the key leaks, rotate it and reload each source that
  pseudonymizes. A pseudonymized column keeps its `pii` tag, and masking still
  applies on the way out.
- A column dropped or pseudonymized after earlier loads keeps its clear values
  in the rows already loaded, until the source is reloaded in full and its raw
  tables are listed in `warehouse_drops.yml`.
- The load refuses a drop or pseudonym that would break the load or leak
  through another path: a resource the source lacks, a dropped key, cursor or
  hinted column, and a pseudonymized cursor or typed column. A cursor dlt
  binds only when the generator starts is checked at the resource's first
  item. A column name with dlt's nested `__` is refused in pipeline.yml: the
  map sees only top-level fields, so it would match nothing and load the
  clear value.
- A file the source writes itself and hands to dlt as it is
  (`dlt.mark.with_file_import`) never passes through the map. The source
  leaves the dropped columns out where it writes the file, and the map reads
  the file's Parquet schema and its hints and refuses the file if a dropped
  column is still there. Any other format, and any pseudonym, is refused for
  such a file.
- The child's `TMPDIR` is a folder inside its package's scratch, so a
  source's own temporary files sit on the build volume under the same ceiling
  and removal, not in the in-memory `/tmp`. DuckDB reads no `TMPDIR`; the
  standard tells a source's own DuckDB to put its `temp_directory` there.

## The api's own failures in its log, 12 December 2026

A refusal of 500 or more is the api's failure, not the caller's, and a person
reading the log must be able to tell which step made it. The api's REST
answer (`answer` in `apps/api/src/admin/routes.ts`) and MCP tool results now
write one `refused` line for each: its status, code and field, where it was
thrown, and each cause by its class name, code and constraint with where it
was thrown. The line carries the request's own id, which the caller sees as
`X-Request-Id`, and the request id of the audit row the query service wrote,
so the two sides join: for a refusal before anfra, one inside it, and a
stored result's or download's.

- What a refusal's message, value, rule or suggestion says is never logged,
  nor any cause's message: each can quote the caller's AQL, a filter literal,
  a row, a masked value, a connection string or a database user. Postgres's
  own message is left out too, unlike `describeError`, because a connection
  failure's names the database user.
- A stack's frames are read only after the error's message ends, the
  header's first line is always dropped, and a line counts only in a frame's
  exact form, a code name and a location with its line and column, and only
  when that location is in the api's own folder (the checkout, or `/app` in
  the image) or one of node's modules. A message that runs over lines shaped
  like frames adds none, and neither does one changed after the stack was
  formatted, unless its text spells the api's own folder; a cleared message
  whose header still holds one gives no frames. No code in the api changes a
  message or stack after an error is made.
- Names, codes and constraints are kept by shape, so a lowercase snake_case
  name can appear: a relation or column name from a 5xx such as
  `column_unrecorded`, or a schema's constraint name. Neither is a row value.
- Reading a cause that throws (a getter on its code, say) logs the refusal's
  status and code with `cause: unreadable`, and the answer is unchanged.
- A code or constraint is logged only in a shape no value takes: a SQLSTATE,
  a Node or undici code, or a lowercase snake_case name. A hyphen, dot or at
  sign never passes, so no host, address or value such as `DK-7731` does.
- A field is logged only if it is shaped like a name.
- Refusals under 500 are the caller's, are answered in full, and are not
  logged.

`apps/api/src/http/refusal-log_security_test.ts` feeds a refusal whose
message, value, rule and causes quote a filter literal and a connection
string, and proves neither reaches any log line, over REST and MCP.
