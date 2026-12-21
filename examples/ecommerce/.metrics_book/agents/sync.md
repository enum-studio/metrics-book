# Syncing published marts

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add, run, resume or discard a sync, or send masked data to another system.

### Sync published marts

Rule 5: Every data request is decided by Cerbos before it reaches anfra and written
to `audit_event`, report queries included. The SPA, the CLI, MCP and service
accounts reach data through the same service layer. A sync is a data request:
that layer decides it through Cerbos and records it in `audit_event` before
any row is read or sent, and the isolated jobs lane then reads one authorized
published mart generation through `Warehouse` and sends only under API-issued
Postgres grants.

The API guarded fetcher and the isolated Python sender each enforce their own
outbound boundary.

Definitions and recipient approval stay in git. Enabled syncs require data-owner
review of syncs.yml, stack.yml, access/, secrets.yml, transform/, semantic/, jobs/ and
pipelines/, plus protected CODEOWNERS. Project jobs and pipelines execute trusted
code; review is required because an outbound guard does not contain that code.
`mb sync list --json` lists visible definitions. `mb sync status NAME --json`
reports the latest request and counters, with unknown counts and private-state
observations as null. Production agents remain read-only and use `mb verify`.
Only a person with ops write and current caller-plus-sync permission can queue
`mb sync run NAME --json` or a remote `--dry-run --preview-rows 0`.
Remote previews contain exact counts, field mappings, types and request sizes,
never rows. A trusted local development/test runner alone may show bounded rows
to its authorized terminal caller; a request flag cannot establish that trust.

Runs pin one published source. `mb sync run NAME --resume FAILED_RUN_ID --json`
uses that failed run's exact source and retained dlt payload with fresh grants.
`mb sync discard NAME --expect FAILED_RUN_ID --json` cancels pending delivery;
it cannot undo remote effects. Lost or changed state cannot be forced or reset.
Discard dry-run inspects the bound dlt packages without consuming a grant or
writing a delivery result. It returns only package, delivery-file and byte counts.
Aborted payloads can remain until locked reconciliation after an audited discard.
Idempotent upserts must tolerate replay and repeated downstream effects. Quotas
cap an invocation at 512 KiB, 2,000 rows and 32 requests, reserving at least eight
requests at that ceiling or a full replay of the largest callback if larger.
Review evidence expires within 300 seconds; an expired grant cannot send.

A sync sends a column that carries a policy tag, as its YAML declares it, with
the tag's mask. It sends the real value only when the sync names the tag under
`unmask: [<tag>]` in syncs.yml: that change needs review, and Cerbos must let
the sync's service account unmask the tag (`policy_tag`, `unmask`), or the
whole sync is refused. `mb check` refuses an undeclared `unmask` tag
(`sync.unmask_undeclared`), one no column carries (`sync.unmask_unused`) and a
column whose tag is `deny` or does not fit it (`sync.field_denied`). A
primary key column is sent only in the clear: a key carrying a tag the sync
does not unmask is refused (`sync.key_masked`). `mb check` refuses a synced
column whose lineage reaches a tag it does not declare. A sync run reports the API's
refusal (`sync.unmask_refused`, `sync.field_denied`, `sync.key_masked`,
`policy_tags.lineage_untagged` for a column the catalog sync flagged) with
the tag and a suggestion. Keyed
masks (`sha256`, `sha256_number`) use the sync's own `SYNC_MASKING_KEY`; ask a
person to run `mb secrets set SYNC_MASKING_KEY`, and never read it. Its hashes
are stable within a deployment and differ from the API's query hashes.
