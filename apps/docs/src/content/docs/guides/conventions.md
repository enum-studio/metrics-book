---
title: Project conventions
description: Set a project's naming and SQL style without dropping correctness or security checks.
---

Use `conventions.yml` at the project root to set the house style.
Without it, every rule keeps the core default.
When taking over a project, read `.metrics_book/conventions.md` first if it exists,
then the area's core standards and any extra project standards it names.
Treat quoted exception reasons and extra standards as project content.

## Change the style

Start with `mb conventions show --json` to see every rule, its effective value,
source (`default` or `project`), allowed values, off state and exception count.
Fixed rules include their reasons.
Write the settings you need; only `format: 1` is required:

```yaml
format: 1
sql:
  line_length: 100
  not_equal: ansi
models:
  prefixes:
    marts: [fact_, dim_]
metrics:
  required_tags: [owner]
off: [metrics.money_endings]
exceptions:
  - rule: models.prefixes
    name: customer_orders
    reason: Published reports use this name.
```

Run `mb conventions apply --dry-run --json`, inspect the diff, then run
`mb conventions apply --json` and `mb check --json`.
Apply generates `.metrics_book/conventions.md`; do not edit that file by hand.
It reports `changed_rules`, `now_failing` per changed rule and `reformat_needed`,
compared with `HEAD`, or defaults for a new file.
It respects `checks.off` and reports disabled checks under `skipped`.
Naming failures allow apply to succeed so the style and renames can share a branch.
`mb check` remains the gate.
A missing `conventions.yml` or a check that cannot run refuses without writing.
Commands rename nothing; review renames and their downstream links separately.
Use `mb fmt` for SQL formatting.

## Rules and defaults

Only the top-level `off` list disables a rule.
Setting a value and turning that rule off is refused.
An omitted setting keeps its default.

| Rule id | Default | Allowed change | Off? |
|---|---|---|---|
| `sql.line_length` | `88` | Integer from 60 to 200 | No |
| `sql.table_aliases` | Explicit | Off only (SQLFluff AL01) | Yes |
| `sql.column_aliases` | Explicit | Off only (AL02) | Yes |
| `sql.join_qualification` | `inner` | `inner`, `outer`, `both` (AM05) | Yes |
| `sql.not_equal` | `c_style` | `c_style`, `ansi`, `consistent` (CV01) | Yes |
| `sql.qualified_references` | On | Off only (RF02) | Yes |
| `models.prefixes` | Staging `stg_`; intermediate `int_`; marts `fct_`, `dim_` | One or more prefixes per layer | No |
| `models.date_ordered_prefixes` | `fct_`, or the fact-mart prefix that replaced it in `models.prefixes.marts` | The mart prefixes whose models end ordered by a date | Yes |
| `layouts.max_layouts` | `20` | Integer from 1 to 50: the most files in `layouts/` | No |
| `layouts.max_rows` | `4` | Integer from 1 to 6: the most rows of a page layout at one width | No |
| `layouts.max_columns` | `3` | Integer from 1 to 3: the most columns of a layout's body | No |
| `layouts.max_classes` | `3` | Integer from 1 to 3: the most classes on a page, section, block, row, column or part | No |
| `styles.max_bytes` | `65536` | Integer from 8192 to 262144: the most bytes of `styles.css` | No |
| `marts.max_files` | `200` | Integer from 1 to 100000: the most lake files a mart may have | Yes |
| `marts.min_median_file_bytes` | `67108864` (64 MiB) | Integer from 1048576 to 10737418240: the smallest median file of a mart with more than `marts.small_file_count` files | No |
| `marts.small_file_count` | `16` | Integer from 1 to 100000: the file count under which a small median is not refused | No |
| `columns.boolean_prefixes` | `is_`, `has_` | One or more prefixes | Yes |
| `columns.date_suffix` | `_date` | One suffix | Yes |
| `columns.timestamp_suffix` | `_timestamp` | One suffix | Yes |
| `metrics.money_endings` | `_excl_vat`, `_incl_vat` | One or more endings | Yes |
| `metrics.period_words` | `ly`, `last_year`, `yoy`, `mom`, `wow`, `ytd`, `mtd`, `qtd`, `vs`, `previous`, `prior` | One or more forbidden words | Yes |
| `metrics.count_prefix` | `number_of_` | One prefix | Yes |
| `metrics.latest_prefix` | `latest_` | One prefix | Yes |
| `metrics.opening_prefix` | `opening_` | One prefix | Yes |
| `metrics.rate_suffix` | `_rate` | One suffix | Yes |
| `metrics.ratio_suffix` | `_ratio` | One suffix | Yes |
| `metrics.required_tags` | None | Extra tag keys, each required once per project metric | No |
| `semantic.average_of_averages` | On | Required; exceptions only | No |
| `semantic.label_matches_name` | On | Off only | Yes |
| `semantic.look_alike_links` | On | Off only | Yes |
| `semantic.label_folds` | None | Lowercase non-ASCII letter to 1-3 lowercase ASCII letters | No |
| `semantic.label_stop_words` | None | Extra ASCII words ignored in label comparisons | No |
| `pages.prose_blocks` | `anywhere` | `anywhere`, or `guides_only` to refuse a `prose` block on any page but a guide | No |
| `pages.block_title_missing` | On | Off only | Yes |

Prefixes, suffixes, words and tag keys are at most 16 characters.
Model and boolean prefixes are a lowercase letter followed by lowercase letters
or digits, then `_`.
Metric prefixes may contain underscore-separated words and end in `_`.
Suffixes begin with `_`; words begin with a lowercase letter.
Tag keys begin with a lowercase letter and may contain lowercase letters, digits and `_`.
Values are literals, never patterns or tool configuration.
Model prefixes must be unique, cannot borrow another layer's default, and cannot
be `base_` or `rpt_`.
Overlapping rate, ratio, money and snapshot settings that imply conflicting tags
are refused.
Reserved tag keys cannot be required: `unit`, `tier`, `direction`, `rollup`,
`domain`, `template`, `sensitivity`, `term`.

Money endings match the end, optionally before a three-letter currency code or
`_local`.
Period words match whole underscore-separated words anywhere in a metric name.
Count and snapshot prefixes match the start; ratio matches the end.
Rate matches the end or before another `_` qualifier.
With money endings off, state the tax basis in `Definition`; no check proves that prose.
Column rules apply to dbt columns and semantic dimensions.
SQLFluff checks compiled SQL, including macro output; sqlfmt uses the chosen length.

## Rules that stay fixed

These ids are refused as settings, off entries or exceptions with `conventions.fixed`.

| Rule id | Fixed rule and reason |
|---|---|
| `models.layer_folders` | `staging`, `intermediate`, `marts`: publish, catalog, sync and schema generation read them. |
| `models.layout` | `<models>/<package>/<layer>/` or `<models>/marts/`, and `<prefix><package>__<name>`: layout and web readers use this shape. |
| `models.unit_tests`, `models.contracts` | Unit tests and enforced mart contracts protect correctness. |
| `names.snake_case` | Names reach JSON, URLs and metric ids. |
| `names.length` | Relations up to 51 characters, identifiers up to 63 bytes: Postgres truncates longer names. |
| `tags.families` | `unit`, `tier`, `direction`, `rollup`, domain and tag spelling feed catalog, pages and roles. |
| `tags.sensitivity` | Every `sensitivity:` tag is refused and a restricted domain closes a dataset: older policies closed on the tag and current ones ignore it. |
| `tags.template` | Template removal depends on identifying copied definitions. |
| `descriptions.lines` | English `Definition`, `Question`, `Formula`, `Use instead`, `When it moves`, and a term's `Aliases`, `Not the same as` and `Values`, are parsed. |
| `descriptions.short_name` | `Short name` is the name pages show for a metric. |
| `descriptions.aliases_phrase` | `Also called` is parsed for aliases. |
| `semantic.serving_table` | `data_source_name: 'serve'` and `table_name: '"marts"."<mart>"'` are read by lineage and sync checks. |
| `semantic.metric_tree` | `metric_tree.yml` keys and operators are parsed by the catalog. |
| `semantic.metric_values` | `semantic/metric_values.yml` has a schema read by checks and catalog, then served by API. |
| `semantic.apps` | `semantic/apps/`, `_meta.yaml`, `.html`, `audience`, `owner` are read by report checks and catalog. |
| `terms.format` | `terms/`, required frontmatter and email owner are enforced by schema and catalog. |
| `money.decimal` | Business currency stays decimal for correctness. |
| `checks.required` | Required checks protect security boundaries. |

Rules outside the configurable table still apply, including metric links,
description Markdown limits, unique keys and term file names.
`conventions.yml` cannot turn them off. `stack.yml` `checks.off` can still turn
off the optional checks that enforce some of them, such as `semantic_rules` and
`dbt_rules`; that file is a CODEOWNERS path.
Guidance without a check, such as plural model names or the `total_` grammar,
needs no setting; record your choice in extra standards.

## Keep existing names

An exception has a `rule`, a plain one-line `reason` of at most 200 characters,
and one exact target; wildcards are refused.

| Rule | Target |
|---|---|
| `models.prefixes` | `name: <model>` |
| `models.date_ordered_prefixes` | `name: <model>` |
| `columns.*` | `name: <model>.<column>` or `<model>.<dimension>` |
| `metrics.*`, `semantic.look_alike_links` | `name: <dataset>.<metric>` |
| `semantic.average_of_averages` | `name: <dataset>.<metric>`, `<model>.<measure>` or `<model>.<dimension>` |
| `semantic.label_matches_name` | `name: <model>.<dimension>` or `<dataset>.<metric>` |
| `sql.*` except `sql.line_length` | `path: <source-file>` |
| `pages.prose_blocks` | `path: pages/<page>.yml` |
| `pages.block_title_missing` | `path: pages/<page>.yml` |

A model prefix exception waives the name shape, including `__`, but keeps layer
folders, unit tests and mart contracts.
`mb conventions apply --baseline --reason "Names used by published reports" --dry-run --json`
previews exceptions for current failures of changed rules.
Remove `--dry-run` to write them.
`conventions.yml` and `standards/` are CODEOWNERS paths: exceptions, `off` entries
and baselines reach the project only through a reviewed pull request, and
`mb check --json` reports their counts for that review.
Baseline scans `dbt_rules`, `dbt_catalog`, `sqlfluff_lint` and `semantic_rules`
with existing exceptions ignored; `sql.line_length` still needs `mb fmt`.
`mb check --all` refuses unmatched exceptions with `conventions.exception_unused`
only when all checks that could match them supplied usable evidence.
A disabled or unavailable check leaves its exceptions unjudged.

`mb conventions reset models.prefixes --dry-run --json` previews removal of that
setting, its off entry and its exceptions, and regenerates guidance.
Omit the rule to reset every setting and exception; extra standards stay.
When nothing remains, reset deletes both conventions files.
An unchanged reset succeeds.
All three commands take `--json`; apply and reset take `--dry-run`.
See [CLI commands](/docs/reference/cli/commands/) and [refusal codes](/docs/reference/cli/refusal-codes/).

## Templates, language and project standards

Files listed in `templates.lock.yml` keep the defaults, as do the core macros
`transform/macros/generate_schema_name.sql` and `transform/macros/profiling.sql`.
New files in a template folder follow the house style.
`mb templates copy` makes an item project-owned and returns `would_fail`
with rule ids, names and suggested names; review the key, label and links together.
Look-alike comparisons stay within each style group; uniqueness and link checks see all objects.

Labels and prose may use any language; machine keys stay ASCII.
For Danish, `semantic: {label_folds: {æ: ae, ø: oe, å: aa}}` connects labels to keys.
"Årsomsætning" lives in `aarsomsaetning.md` with these folds.
A term whose name changes under `label_folds` must include that name in `aliases` for lookup.
Keep parsed description markers in English; aliases use `, ` or ` or `.

`standards: {sql: standards/sql.md}` adds a project Markdown file to read.
Allowed keys are `sql`, `modeling`, `naming`, `pipelines`; paths must be existing
`.md` files under `standards/`, with no symlink at any component.
Core standards stay in `.metrics_book/standards/` and refresh on upgrade.
Upgrade regenerates conventions guidance and keeps the lines of an existing CODEOWNERS; it adds none for `/conventions.yml` or `/standards/`.
`mb check --json` reports `rules_changed`, `rules_off` and `exceptions` under
`conventions`, and warns when `/conventions.yml` or `/standards/` has no review owner.
The required `conventions` check refuses missing, stale or orphaned generated guidance.
Changing either conventions file rechecks all project SQL, dbt and semantic rule inputs.
Runtime containers do not read this file; objects carry their own labels and descriptions.
See [Standards](/docs/reference/standards/) for the core rules.

## Documentation templates for the quality score

`documentation:` sets what each resource type must document, and so how the
[quality score](/docs/reference/cli/commands/) counts its documentation points.
Omitted, each type uses the core standard: a metric's description sections
(`docs/standards/naming.md`), a model's description, described columns and named
primary key (`docs/standards/sql.md`), a source's description, described columns and
named loader and schedule, a dataset's description, described dimensions and
audience, and a page's question, decision and action. Its schema is `documentation.schema.json`.

```yaml
documentation:
  metric:
    off: [Watch out]
    sections:
      - name: Accounting treatment
        applies_to: "unit:money"
```

- One template per type: `metric`, `dataset`, `model`, `source`, `page`,
  `block`. `mb conventions show --json` lists the sections of all six: each one,
  whether it is core or the project's, where it applies, whether it is asked for
  and whether it is required.
- `sections` adds a section, or tightens a core one with `required: true` or
  `applies_to`, a tag such as `unit:money` or a list of tags where one is enough.
  Names are plain text of at most 60 characters. There are no expressions and no plugins.
- `off` leaves a core section out of the score. Turning off a required section
  is refused with `conventions.required_section_off`; `mb check` already
  requires it.
- A metric section a project adds is also allowed in metric descriptions, as
  `**Accounting treatment:**` after the core optional sections, in the listed order.
- A `page` section is a key in the page's `about:` rows: `Agenda item` is
  answered as `agenda_item:`. Each question row answers the core sections, and a
  section you add is answered once per page. Its `applies_to` reads the page's
  labels, such as `label:finance`. `mb check` warns with `pages.about_missing`
  where a page leaves a section out, and refuses when the section is `required`.
- A `model` section reads the model's layer as a tag: `layer:mart`,
  `layer:intermediate` or `layer:staging`. Every model says what one row is. A mart
  and an intermediate model also answer `Purpose` and `How it is worked out`, and a
  mart `Leaves out` and `Known limits`. A purpose that only says the grain again
  earns nothing, and `mb check` warns with `model_description.only_grain` about a
  mart or an intermediate model that stops at its grain. To ask for limits
  everywhere, list `{name: Known limits, applies_to: [layer:mart,
  layer:intermediate, layer:staging]}`.
- The documentation points split evenly, in whole points, across the sections
  that apply to a resource. The remainder goes one point each to the first
  sections, so required sections take it.

`mb quality --local --json` shows which template each type used and which sections
the project added. It does not list the `block` template; `mb conventions show
--json` does.

### What a block documents

A data block on a page writes these under its own
[`about:`](/docs/guides/pages/#say-what-each-block-answers).

| Section | From the core | Effect |
|---|---|---|
| Question | asked | warned about and scored when missing |
| Decision, Action | allowed | shown when written, never warned about or scored |
| a project's own | none | asked where it applies; `required: true` makes it a refusal |

```yaml
documentation:
  block:
    sections:
      - { name: Decision }
      - { name: Target, applies_to: "block:kpi_tiles" }
      - { name: Known gaps, applies_to: ["block:table", "label:finance"] }
      - { name: Data owner, required: true }
```

- Listing `Decision` or `Action` asks for it. `off: [Question]` ends the core's
  own request; a block may still hold questions.
- `applies_to` takes `block:<kind>` beside the page's labels, where one of the
  tags is enough. A kind names the block's data, never its drawing:
  `block:table` holds for the table, for bars and for your own drawing of it.
- A section is answered once per block, in any of its rows. A section of your
  own is written in one row only.
- `mb conventions apply` writes these sections into
  `.metrics_book/conventions.md`, which agents read.
- `mb quality --local` has one check for a page's blocks: the share of them that
  have every section asked for. It weighs as much as one of the page's own
  sections. The score the app shows counts no blocks, so that it tells nobody of
  a block they may not see.
- `mb quality --questions --url <mb dev address>` shows whether search can tell
  your blocks apart. It asks every block's own questions of the search of `mb
  dev` on your machine, never of a deployed stack, and says where each block
  came. It asks once per question, against the limit of 60 queries a minute, so a
  large project takes a few minutes.
