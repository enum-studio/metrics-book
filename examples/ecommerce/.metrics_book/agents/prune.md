# Prune reviewed warehouse objects

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you remove a template or prune warehouse objects.

## Prune reviewed warehouse objects

`mb templates remove` adds `warehouse_drops.yml` for review in git. Review each
object before merging. `mb templates remove ecommerce --sample-only` lists only
the sample's raw schema and staging relations, keeping the contracts and marts.
Delete an entry to keep its data. `--keep-data` writes no drop entry.
Removal reflows edited collections in files that already passed `mb fmt`.
Other bytes stay unchanged. An already unformatted file gets a warning to run `mb fmt`.
Reinstall cancels full-removal entries; sample-removal entries stay while the
lock records the sample as removed. Objects outside listed
schemas and relations are never pruned. An applied entry is one shot unless restore loses its
application history. Inside a listed raw schema, tables named by dlt's
`_dlt_version` are dropped too; other tables block the entry. A listed table's
added columns and rows go with it.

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
Clear a wait by changing what the plan names in a reviewed pull request, or
delete the entry to keep the data.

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
Prune does not read semantic models: anfra cannot reach raw or staging schemas
(`warehouse_reader` is denied access to `staging` and `raw_probe`, and
the worker's serving files hold only the marts, as tables and as views).

When syncs are enabled, `mb check` compares CODEOWNERS with the protected base,
using origin's default branch or `--protected-base BRANCH`. Missing base evidence
refuses. `mb verify` reads the API's expiring evidence of GitHub's
base-branch code-owner review. Local refs can be forged, so mb verify against the real default branch stays the gate.

For Infisical internal services, a person runs `mb secrets start --container
serve_init` and then `--container anfra` with each service's host identity.
`--dry-run --json` previews the plan without provider or Docker calls.
Native monitors and restore use the same command with their container name.
Each launch checks and injects one authenticated folder snapshot.
Native monitoring runtime must match `mb fmt` output before authentication.
Restore also requires the operator's explicit BACKUP_PATH.
The host must set MB_INFISICAL_DOMAIN independently of the checkout; a mismatch
with stack.yml refuses before authentication.
Infisical email launches also require MB_ALERT_SMARTHOST as a reviewed literal outside the project,
exactly matching alert_email_smarthost. Never derive it from the checkout.

Metric teams are owner: tags in git. Named owners and titles are database state.
Read them with `mb owners list METRIC --json`; follow with `mb follow METRIC`,
`mb unfollow METRIC` and `mb follows --json` using your own sign-in.
Agents do not run `mb owners set`, `mb owners unset` or `mb access title` unless a person tells them to.
Those writes need the explicit one-hour `access:write` grant and transactional audit.
Admins assign owners by default. A project grants its owning team's lead role
`metric/assign_owner` in its git policy using the `owner_team` attribute.
