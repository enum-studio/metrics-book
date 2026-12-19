# Labels organize resources and never decide access

A project declares its labels once in `labels.yml` and puts them on resources in
git, so the catalog, search, MCP, the CLI and the web can find and group by them.
Martin asked for this on 29 November 2026 and delegated the design. The
[dated spec](../specs/2026-11-29-resource-labels.md) records it.

## Decision

- **The name is `labels`.** `tags` already means two access features here:
  dataset tags that Cerbos reads, and column policy tags. A third meaning would
  mislead agents and people.
- **A label never opens or closes a dataset, and never decides masking.** The
  api leaves every `label:` tag out of the attributes it sends to Cerbos, and so
  does the dataset catalog that `mb check` and `mb verify` read. No label
  reaches a policy, whatever its text: a restricted domain closes a dataset
  (`access/domains.yml`, [access by domain](../specs/2026-11-29-access-by-domain.md)).
  A security test on each side proves it. See [access](access.md).
- **Definitions change in git** (rule 6). No MCP tool, API route or screen adds or
  removes a label. A label is declared in `labels.yml` with a `description` and
  `applies_when`, so an agent knows when to use it, and an optional `color`.
  Both texts show 500 characters in the catalog. A longer one is cut at a word
  and `mb check` warns: it never refuses the project, so a long sentence stops no
  run.
- **Each resource keeps its labels in its own file**, in the slot its format
  already has. A dbt node uses `config.meta.labels` (or `meta.labels`), AML uses
  `@tag('label:<name>')`, a report or folder uses `labels:` in `_meta.yaml`, and a
  pipeline uses `labels` in its `catalog.json`. Pages, syncs, alerts, actions,
  record types and terms have a `labels:` key. A label on a dbt column is refused.
- **`mb check` is the gate.** It refuses an undeclared label (`labels.undeclared`),
  a malformed `labels.yml` or name (`labels.invalid`) and a label in a wrong place
  (`labels.misplaced`).
- **The catalog stores the declared labels in a table**, `catalog_label`, with
  CHECK constraints, because the database is the authority on what is valid
  (rule 3) and a label has a description a catalog node's attributes do not hold.

## The CLI edits the file and proves it touched nothing else

`mb labels apply` and `remove` change the resource's own file in its existing
format. A YAML file is edited as text, so comments, order and quoting stay. The
result is read back and must equal the old document with only the labels changed;
otherwise the command refuses with `labels.edit_unsafe` and writes nothing. That
covers a flow-style mapping, a merge key or alias that supplies the labels, and
Windows line endings. A change to several resources writes every file or none,
and a write that does not read back is undone.

A label in `dbt_project.yml` (`+meta`) is refused with `labels.misplaced`: no
resource declares it, and it would reach the catalog unchecked. A SQL `config()`
is not a slot either: `mb check` does not read it, so a label written there is
neither checked nor counted. A pipeline's `catalog.json` is read and written
whole, so its keys keep their order and indent and only layout inside a line may
change.

Two choices follow from the formats:

- A dbt model whose `config` is written in flow style, with no `meta` and no
  merged layer, gets its labels under the node's own `meta`, which dbt combines
  with `config.meta`. A `config` that merges a shared layer (`<<: *layer`) or
  holds its own `meta` is refused with `labels.edit_unsafe`: a new `config.meta`
  would replace the layer's `meta` wholesale, and dbt refuses a node with both.
  The suggestion is to write `meta: {<<: *layer_meta, labels: [shopify]}` on the
  node by hand, which needs an anchor (`&layer_meta`) on the layer's `meta`.
- `remove` takes an undeclared label off a resource that carries it. Refusing
  would leave `mb check`'s `labels.undeclared` with no command to fix it.

## Template labels

The ecommerce template declares nine labels (`sales`, `marketing`, `customers`,
`inventory`, `operations`, `profit`, `returns`, `site`, `shopify`) as a block
between `# template:ecommerce@1 labels begin` and `end` markers in `labels.yml`,
each with `template: ecommerce@1` (rule 9). Install merges the block beside the
project's own labels and refuses a project label of the same name. Removal takes
the block out and leaves `labels: {}` when nothing else is declared. A label in
the block that a project resource still carries is kept: removal moves its entry
out of the block into the project's own part of `labels.yml`, without its
`template:` key, and lists it under `kept_labels`. Domains behave the same way
in `access/domains.yml` (`kept_domains`), so removing a template never leaves a
label or domain undeclared and never refuses for one (a maintainer's decision,
29 November 2026). The template
labels its models, sources, datasets and metrics by area, with `shopify` on what
comes from the Shopify sample. It has no reports, so none is labelled.

## Stops being right

When a project needs labels managed outside git by non-technical users. Then
labels become curation state, like [team curation](team_curation.md), with
transactional audit, and this decision is replaced.
