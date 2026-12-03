---
title: Changelog
description: What each release of Metrics Book changes, newest first. Before 0.1, what is built so far.
---

Each release gets an entry here, newest first, with what it adds, what it changes and what an existing project must do to upgrade. Before a release is tagged, `release.py prepare` writes its entry from merged pull requests for review. The release workflow uses that reviewed entry for the GitHub release and what `mb upgrade` shows. Metrics Book follows [semantic versioning](https://semver.org): a change an existing project would fail is a major version, with an `mb upgrade` migration.

## Unreleased: 0.1

Cerbos now starts again by itself after the Docker daemon restarts, on a host
reboot or a Docker update. It used to stay stopped with `cannot access path
.../policies`, and the api restarted without it. Its image keeps the project's
policies in `/config/policies` in its own read-only root instead of a mount.
`mb upgrade` rewrites `compose.yml` and `.metrics_book/stack/cerbos/config.yaml`;
then run `mb build`, once `docker compose up -d --force-recreate
--renew-anon-volumes cerbos`, and `docker compose up -d`. Without that one step,
compose carries the old container's `/policies` mount over, stops with `invalid
reference format` and leaves the old Cerbos serving the old policies.
`mb dev up` takes the step by itself and lists `containers/cerbos` under
`changed`. The project's own files are unchanged, so this needs no `mb upgrade`
migration.

Review digests, project readers and images now select the same supported
definition files. Project checks refuse page and write definitions that would
otherwise be ignored. Use `.yml` files: pages may nest, while action, record,
connection and alert definitions live directly in their respective folders.
Existing development projects may change digest with this core update.
Rebuild the jobs and API images and obtain fresh sync review evidence before
re-enabling an approved sync. The project format remains unreleased, so this
change needs no format migration.

Column policy tags are explicit. At runtime only the tags a column's YAML
declares are masked: nothing is inherited through column lineage, in the
catalog, syncs or previews. A project that relied on inheritance now fails
`mb check` with `policy_tags.lineage_untagged` on each derived column that
lacks the tag. For each tagged source column, run
`mb tags apply <tag> <source>.<table>.<column> --downstream`, review the diff,
and run `mb check` again. A derived column that no longer carries the value
states `meta: { declassify: { <tag>: "<reason>" } }` instead. A column
`mb check` cannot trace takes every tag upstream of its model until it states
each one, and a model whose output columns it cannot name needs an enforced
contract. `mb check` now compiles the project offline when a column carries a
tag. Nothing is released, so this needs no `mb upgrade` migration.

Syncs now send every column that carries a policy tag with the tag's mask. An
existing sync without `unmask` keeps passing
`mb check`, but its tagged columns are sent masked from this update on. To send
a tag's real values, add `unmask: [<tag>]` to the sync in `syncs.yml`, have it
reviewed, and let the sync's service account unmask the tag in
`access/policies/policy_tag.yaml`. A sync with a `sha256` or `sha256_number`
mask needs `SYNC_MASKING_KEY`, which `mb secrets provision` and
`mb secrets generate` now make, or a person sets with `mb secrets set`.

A primary key carrying a tag the sync does not unmask is refused
(`sync.key_masked`): unmask the tag or choose another key. A failed sync's
retained package now records the masks it was packaged under. A package
retained before this update holds none, so it cannot be resumed: discard it
with `mb sync discard <sync> --expect <failed run>` and send a fresh run.

The first release has not shipped. The commands in the [quickstart](/docs/quickstart/) describe the intended published installation. Updated 25 November 2026.

The development tree includes the data runner, DuckDB and Postgres warehouses,
governed catalog and MCP connector, remote CLI commands, People access,
team curation, monitoring and backup recovery. Docs, deployment guides,
agent evaluations and release packaging are implemented. These are development
features, not a claim that release validation has passed.

Pages adds project-defined pages, entity views, reusable blocks, records and
actions, page previews, presentation mode, and PDF, PowerPoint and Markdown
exports. Notification delivery supports email and Slack. The e-commerce template
includes page definitions and removable sample data.

Public-release work remains: integration of outstanding fixes, independent
security review, the coordinated release proof, public-demo acceptance and
operator deployment checks. BigQuery and Snowflake remain early access
warehouse options, not supported choices for this release.

The [design](https://github.com/enum-studio/metrics-book/blob/main/docs/specs/2026-10-25-open-data-stack.md) describes every phase in full, with the reasons behind each decision.
