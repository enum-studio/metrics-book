# Column policy tags

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you tag a column, choose a mask, declassify a value or decide who may see a column.

### Column policy tags

A policy tag such as `pii` marks columns whose values not everyone may see.
Every tag is the project's own, declared in `access/policy_tags.yml` with its
description, `applies_when`, examples, `mask` and `aggregates`. The app's
Policy tags pages show that text to every caller, the anonymous demo included,
and a `declassify` reason to whoever sees its column, so write no secret or
private detail in either.

- Read `mb tags show <tag> --json` before you tag a column, and follow its
  `applies_when` and `not_examples`.
- Tag what points to a person together with other columns too, such as a
  postcode, a birth date or a rare job title. Readers can list the rows behind
  a number, and a list of one or two rows shows every untagged column in full.
  `hidden: true` on an AML field only keeps it off screens; a tag protects it.
- Only declared tags are masked: nothing is inherited at runtime. Write the
  tag on every column that carries the value, in its YAML:
  `meta: { policy_tags: [pii] }`. `meta: { pii: true }` counts as `pii` where
  the project declares `pii`. An AML field takes the tags of the columns it
  references.
- Tag the column where the value enters the project, usually the dbt source,
  then run `mb tags apply <tag> <source>.<table>.<column> --downstream
  --dry-run --json` and again without `--dry-run`. It writes the tag onto
  every column derived from that one through column lineage, all of it or
  none, and lists under `needs_review` each column it cannot trace, that no
  YAML declares, or that reads the value through a snapshot or package
  model. `--upstream` writes it onto every column a column passes
  through unchanged or renamed, never one it is computed from.
- `mb check` is the guard. It refuses a column whose lineage reaches a tag it
  neither carries nor declassifies (`policy_tags.lineage_untagged`), and a
  column it cannot trace takes every tag upstream of its model, so it states
  each one. It reads each query twice, and traces a column only where both
  readings agree on where its value comes from. It does not catch every query,
  so ask a person to review a model that reads private columns. It traces only columns,
  aliases, literals, operators, `case`,
  `cast`, `coalesce` and the functions sqlglot knows. It cannot trace a
  UDF or macro call, `getvariable()`, `current_setting()`, `#2`, a
  parameter, a whole row (`to_json(c)`), a `*` inside an expression,
  `COLUMNS()`, a column read through `from t as c(a, b)`, a pivot, a natural
  or positional join, a name written twice in one select, a column beside an
  expression without an alias (give every expression one with `as`), a `union`
  of a table's `*` (name the columns in each half), an `unnest` of a column
  (cast it first, `unnest(tags::varchar[]) as tag`), nor any column of
  a model whose Jinja reads `target`, `is_incremental()`, `var()`,
  `env_var()` or `flags`. A model with a pre-hook, a post-hook or an
  on-run hook, other than `grant select on {{ this }} to <role>` and the
  profiling hook `mb init` writes, takes every tag on every column. A model
  whose output names it cannot match (a repeated alias, an expression without
  an alias such as `email::varchar`, `union by name`) is refused on
  `<model>.*` until each output is aliased or its contract is enforced. It refuses a
  tagged column that passes an untagged one through
  (`policy_tags.upstream_untagged`). Each refusal's suggestion is the
  `mb tags apply` command that fixes it, and `mb tags --json` lists them under
  `lineage_refusals`.
- A source column that no YAML declares can carry no tag, so a model that reads
  it under a new name would show its values in full. Where any column is tagged,
  `mb check` refuses each one a model reads, in a filter, a join condition or
  through a `select *` of that model too (`policy_tags.source_column_undeclared`). Look at what it holds,
  declare it with its `data_type`, and tag it when it points to a person. When
  the load renamed a column, correct its name in the YAML and keep its tag: the
  catalog sync names each tagged column its loaded table does not have, in the
  job's log. dlt's own columns (`_dlt_id`, `_dlt_load_id`) need no declaration.
- A metric's targets follow its value: a person the metric is withheld from
  reads none of its targets and sets none, whatever role sets targets. The
  targets of all metrics share one column in the plan mart, which keeps its own
  tag. Tag a metric that has targets, and give its targets a tagged column of
  their own there. `mb check` warns where it can trace the gap
  (`policy_tags.target_untagged`), and its suggestion says how to close it.
- The catalog sync runs the same check after each build. A column it refuses
  is locked in the catalog and refused to every caller, admins included, with
  `policy_tags.lineage_untagged`, the column, the upstream tagged column and
  the same suggestion: in queries, CSVs, page exports and syncs. Previews and
  profiles leave the column out and list it under `withheld_fields` with
  the same code, origin and suggestion; test details stay at status. Run the
  suggestion and deploy to clear it.
- A column derived from a tagged one that no longer carries the value states
  `meta: { declassify: { pii: "<reason>" } }` instead of the tag. A column
  that passes the value through unchanged, renamed, or only through
  `lower`, `upper`, `trim`, `cast` or `coalesce` cannot declassify it
  (`policy_tags.declassify_unchanged`). An AML
  dimension or measure adds a tag with `@tag('policy:<tag>')` and never drops
  one. Declare the tag on the column a dimension shows too: a tag on the
  dimension alone guards no other column that holds the value, and unless a model
  writes the dimension with `#SOURCE.` or without a definition it leaves the column
  clear under its own name (`policy_tags.unplaced_dimension`, a warning). `mb tags candidates <tag> --json` gives hints to review, never tags to
  apply unread.
- A tag's `mask` is `sha256`, `sha256_number`, `null`, `constant`, `deny`,
  `last4`, `year` or `{round: {step: 10000}}`. `sha256_number` and `round`
  need a number, `last4` text and `year` a date or timestamp. `aggregates` is
  `allowed`, `count_only` or `deny`, and a `deny` mask needs `aggregates: deny`.
  `allowed` means anyone can compute aggregates on real values, including
  per person when a per-person dimension exists; use `count_only` or `deny`
  to hide individual values.
- `mb check` refuses an undeclared tag, a tag missing a field, a mask that
  does not fit the column type, a tag named for a built-in role such as `ops`
  and a declassify without a reason, and lists every declassification.
  `mb tags --json` lists them too.
- A template's tags sit between its begin and end label lines in
  `access/policy_tags.yml`. To change one, first delete those two label lines:
  the tag becomes the project's own and stays when the template is removed.
  `mb templates remove` refuses while a column relies on the template's `pii`
  through `meta: { pii: true }`.
- A query answer masks each value a tag hides from you, lists it in
  `masked_fields` with its tag and mask, and shows a `sha256` value as `h_`
  and 16 hex characters; a query that uses a masked field where its mask
  does not hold is refused with `masked_field_filter`, `masked_field_use` or
  `masked_field_denied`, the field, the tag and a suggestion that passes.
  While a field is masked for you, AQL or query input that calls a SQL
  passthrough function (`sql_*`, `agg_*`, `ai_*`) is refused with
  `masked_field_passthrough`; use AQL functions instead.
  A query that names a measure or metric hidden by its own tag may not hold
  arithmetic, casts or functions that can fail on a stored value
  (`masked_field_use`); put the computation in a definition.
- For everyone, a passthrough may name only a native function that reads
  nothing but its arguments, as a plain quoted first argument
  (`sql_text('lower', field)`); `query_to_xml`, `read_csv`, `current_setting`
  and the like, and every `ai_*` call, are refused with
  `passthrough_not_allowed`. Under row rules, AQL and query input may hold
  no passthrough (`row_scoped_passthrough`) and nothing else that can fail on
  a stored value: arithmetic, casts, comments, `matches`, `like` or `ilike`
  without a plain quoted pattern free of backslashes, a number with more than
  six decimal places or 19 digits, and functions other than the aggregates,
  date grains, metric modifiers, `case` and `coalesce` are refused with
  `row_scoped_expression`. A passthrough never takes a
  piped receiver. Under a row rule no AQL that computes runs, whether a
  person typed it or it came from a page or report in git: put the
  computation in a governed metric or a dbt model. A definition in git may
  call a passthrough, but never to a function that reads files, relations,
  SQL text, settings, the catalog or a sequence (`passthrough_not_allowed`):
  read that in a dbt model.
- The catalog sync marks a semantic field whose references it cannot resolve,
  so it takes every tag of its model's mart (`policy_tags_fallback`), and
  columns carrying a tag whose mask does not fit their type
  (`policy_tags_unfit`); a semantic model holds its
  measures' tags under `measure_policy_tags`, `measure_policy_tags_unfit`
  and, for their own `@tag`s, `measure_policy_tags_own`.
  Catalog answers carry them beside the tags, and the catalog screens show
  them next to the chips. `mb tags` reads files and cannot list them. Fix the
  field's references, or the type, where the catalog shows one. An array column fits
  only `sha256`, `null`, `constant` and `deny`.
