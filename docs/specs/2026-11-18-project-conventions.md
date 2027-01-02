# Project conventions

Date: 2026-11-18. Status: approved by Martin; implemented, pending phase verification and security review. Facts
about today's code were read at `build/reverse-etl` on this date.

A project can replace the default naming and SQL style with its own, through
one file: `conventions.yml`. Agents read the result, `mb check` enforces it and
`mb fmt` formats by it, so a house style gets the same guarantees the defaults
have. A project without the file behaves exactly as it does today.

The file covers the whole path a name or a description travels: SQL, dbt models,
the semantic layer, and the context people and agents read, such as labels,
descriptions and terms. It changes style only. It is typed and holds no code,
like the brand settings. Anything the API, publish, the catalog, MCP or access
control parses stays fixed, and `mb` says why when asked to change it.

## Why

Today a project has one way out: `checks.off` in `stack.yml` turns off a whole
check. A team that writes `fact_sales__orders` instead of `fct_sales__orders`
must turn off `dbt_rules`, and with it the unit test, contract and length rules.
A company that does not report VAT must turn off `semantic_rules`, and with it
the tag rules the catalog needs. Editing `.metrics_book/standards/` does not
help, because `mb upgrade` refreshes that folder and no check reads it.

## The file

`conventions.yml` sits at the project root and stays there as project state.
Every key except `format` is optional. A key left out keeps its default.

```yaml
format: 1

sql:
  line_length: 100
  not_equal: ansi

models:
  prefixes:
    staging: [src_]
    intermediate: [prep_]
    marts: [fact_, dim_]

columns:
  boolean_prefixes: [is_, has_, was_]
  date_suffix: _on
  timestamp_suffix: _at

metrics:
  count_prefix: antal_
  required_tags: [owner]

semantic:
  label_folds: {æ: ae, ø: oe, å: aa}
  label_stop_words: [af, pr, og, foer, efter]

off:
  - sql.qualified_references
  - metrics.money_endings

exceptions:
  - rule: models.prefixes
    name: customer_orders
    reason: Three published reports link to this name.

standards:
  sql: standards/sql.md
```

## What a project can change

Each rule has a stable id. The id appears in `mb conventions show`, in findings
when the file exists, and in `off` and `exceptions`. Turning a rule off happens
only in the top-level `off` list. Setting a value for a rule that is also in
`off` is refused.

| Rule id | Default | A project can set | Can be off | Enforced by |
|---|---|---|---|---|
| `sql.line_length` | 88 | an integer from 60 to 200 | no | sqlfmt |
| `sql.table_aliases` | explicit | nothing, only off | yes | SQLFluff AL01 |
| `sql.column_aliases` | explicit | nothing, only off | yes | SQLFluff AL02 |
| `sql.join_qualification` | `inner` | `inner`, `outer`, `both` | yes | SQLFluff AM05 |
| `sql.not_equal` | `c_style` | `c_style`, `ansi`, `consistent` | yes | SQLFluff CV01 |
| `sql.qualified_references` | on | nothing, only off | yes | SQLFluff RF02 |
| `models.prefixes` | `stg_`, `int_`, `fct_` and `dim_` | one or more per layer | no | `dbt_rules` |
| `models.date_ordered_prefixes` | `fct_`, or the fact-mart prefix that replaced it in `models.prefixes.marts`; with none, a `conventions.fact_prefix_unknown` note | the mart prefixes whose models end ordered by a date | yes | `dbt_rules` |
| `layouts.max_layouts` | 20 | an integer from 1 to 50 | no | `semantic_rules` |
| `layouts.max_rows` | 4 | an integer from 1 to 6 | no | `semantic_rules` |
| `layouts.max_columns` | 3 | an integer from 1 to 3 | no | `semantic_rules` |
| `layouts.max_classes` | 3 | an integer from 1 to 3 | no | `semantic_rules` |
| `styles.max_bytes` | 65536 | an integer from 8192 to 262144 | no | `semantic_rules` |
| `marts.max_files` | 200 | an integer from 1 to 100000 | yes | `dbt_rules` |
| `marts.min_median_file_bytes` | 67108864 | an integer from 1048576 to 10737418240 | no | `dbt_rules` |
| `marts.small_file_count` | 16 | an integer from 1 to 100000 | no | `dbt_rules` |
| `columns.boolean_prefixes` | `is_`, `has_` | one or more prefixes | yes | `dbt_rules`, `dbt_catalog`, `semantic_rules` |
| `columns.date_suffix` | `_date` | one suffix | yes | the same three |
| `columns.timestamp_suffix` | `_timestamp` | one suffix | yes | the same three |
| `metrics.money_endings` | `_excl_vat`, `_incl_vat` | one or more suffixes | yes | `semantic_rules` |
| `metrics.period_words` | `ly`, `last_year`, `yoy`, `mom`, `wow`, `ytd`, `mtd`, `qtd`, `vs`, `previous`, `prior` | one or more words | yes | `semantic_rules` |
| `metrics.count_prefix` | `number_of_` | one prefix | yes | `semantic_rules` |
| `metrics.latest_prefix` | `latest_` | one prefix | yes | `semantic_rules` |
| `metrics.opening_prefix` | `opening_` | one prefix | yes | `semantic_rules` |
| `metrics.rate_suffix` | `_rate` | one suffix | yes | `semantic_rules` |
| `metrics.ratio_suffix` | `_ratio` | one suffix | yes | `semantic_rules` |
| `metrics.required_tags` | none | tag keys every project metric must carry once | no | `semantic_rules` |
| `metrics.importance` | on | off | yes | Require importance unless role:building_block (pages phase, 24 November). |
| `semantic.average_of_averages` | on | nothing; required, with named exceptions (2 January 2027) | no | `semantic_rules` |
| `semantic.label_matches_name` | on | nothing, only off | yes | `semantic_rules` |
| `semantic.look_alike_links` | on | nothing, only off | yes | `semantic_rules` |
| `semantic.label_folds` | none | a map from a letter to its ASCII spelling | no | `semantic_rules`, term file check |
| `semantic.label_stop_words` | none | extra words two labels may share | no | `semantic_rules` |
| `pages.prose_blocks` | `anywhere` | `anywhere`, `guides_only` | no | `semantic_rules` (15 December 2026: text between a dashboard's blocks goes in a `hint:`) |
| `pages.block_title_missing` | on | nothing, only off | yes | `semantic_rules` |

The SQL values are the ones SQLFluff 4.4.0, the pinned version, accepts. SQLFluff
reads compiled SQL, so output from dbt macros and packages is judged too. That
is why `implicit` aliases are not offered: dbt_utils writes `as` in its `union`
macro, and every model using it would fail.

**How each setting matches.** These keep today's meaning:

- A money ending must end every money metric's name, optionally followed by `_`
  and a three letter currency code, or by `_local` beside a `currency_code`
  column. It may appear nowhere else in a metric name.
- A period word is refused as a whole word anywhere in a metric name.
- `count_prefix`, `latest_prefix` and `opening_prefix` match the start of a name.
- `ratio_suffix` matches the end of a name. `rate_suffix` matches the end, or
  the same text followed by `_`.
- `columns.boolean_prefixes` works both ways, as today: a boolean must use one, and
  a dimension that is not boolean may not. Turning the rule off ends both.
- `semantic.label_matches_name` turns off only the comparison of label and name.
  Names stay `snake_case` and a label stays required.
- `semantic.look_alike_links` is the rule that metrics whose labels share a word
  must link to each other. The shared words it ignores are the fixed naming words,
  the words of every configured metric prefix, metric suffix and money ending, and
  `label_stop_words`.
- `label_folds` applies before labels are split into words, in the label, look-alike
  and term file name rules. "Omsætning" then matches `omsaetning`.
- `metrics.required_tags: [owner]` requires exactly one `owner:` tag on each project
  metric. Tags already reach the catalog, MCP and the CLI, so this adds context
  without a new format.

**Value formats.** Each prefix, suffix, word and tag key is at most 16 characters.

| Kind | Pattern |
|---|---|
| Model and boolean prefix | `^[a-z][a-z0-9]*_$` |
| Metric prefix | `^[a-z][a-z0-9]*(_[a-z0-9]+)*_$` |
| Suffix or money ending | `^(_[a-z0-9]+)+$` |
| Period word or stop word | `^[a-z][a-z0-9]*(_[a-z0-9]+)*$` |
| Required tag key | `^[a-z][a-z0-9_]*$` |
| Fold key | one lowercase letter outside ASCII |
| Fold value | `^[a-z]{1,3}$` |

Stop words are compared after folding, so they are written in ASCII.

**Combinations refused** with `conventions.conflict`:

- A layer with no model prefix. The rules below find a layer's models by them.
- A model prefix used twice.
- A model prefix that is a default prefix of a different layer. Installed
  template models keep the default names, so `int_` on marts would be ambiguous.
- `base_` or `rpt_` as a model prefix. `dbt_project_evaluator` reserves them for
  its own model types, and its prefix decides a model's type before its folder.
- `rate_suffix` and `ratio_suffix` where one ends with the other, or where
  `ratio_suffix` holds `rate_suffix` followed by `_`. A metric has exactly one
  `unit:` tag, so such a name could never pass.
- A money ending that equals or ends with `rate_suffix` or `ratio_suffix`, or holds
  `rate_suffix` followed by `_`, for the same reason.
- `latest_prefix` and `opening_prefix` where one starts with the other, for the
  same reason with `rollup:` tags.
- A required tag key of `unit`, `tier`, `direction`, `rollup`, `domain`, `template`,
  `sensitivity` or `term`. Those keys have their own rules.

### What stays attached to a layer

Today `dbt_rules` requires unit tests for `int_`, `fct_` and `dim_` models and an
enforced contract for `fct_` and `dim_` models. These rules stay. They read the
prefixes from the conventions: unit tests for the intermediate and marts
prefixes, contracts for the marts prefixes.

A `models.prefixes` exception waives the whole model name shape, so `customer_orders`
needs neither a prefix nor `__`. Its folder must still be
`<models>/<package>/<layer>/` or `<models>/marts/`. Such a model has no matching
prefix, so it is selected by its layer folder (`model_layer`) instead. An exception
therefore never removes a unit test or contract rule.

## What stays fixed

Naming one of these ids as a key, in `off` or in `exceptions` is refused with
`conventions.fixed`, and the refusal gives the reason in this table.

| Rule id | Rule | Why it cannot change |
|---|---|---|
| `models.layer_folders` | Folders `staging`, `intermediate`, `marts` | `model_layer` decides what is published, the catalog's layer and the sync checks from them. `generate_schema_name.sql` builds schemas from them. |
| `models.layout` | `<models>/<package>/<layer>/` and the name `<prefix><package>__<name>` | The layout rule takes the package from the name, and the web's table names read this shape. |
| `models.unit_tests`, `models.contracts` | Unit tests and enforced mart contracts | They are correctness rules, not style. |
| `names.snake_case` | `snake_case` names | Names reach JSON, URLs and metric ids. |
| `names.length` | Relation names up to 51 characters, identifiers up to 63 bytes | Postgres truncates longer names. |
| `models.one_name` | A model's relation is its name: no `alias:` | The catalog, lineage and `mb check` use the model's name; the warehouse, AML `table_name` and every query use its relation. |
| `tags.families` | `unit`, `tier`, `direction`, `rollup`, one domain tag, tag spelling | The catalog tree, the metric page, the values page and domain viewer roles read them. |
| `tags.sensitivity` | Every `sensitivity:` tag is refused; a restricted domain closes a dataset | Older policies closed on the tag and current ones ignore it. |
| `tags.template` | The template tag | Rule 9 in `AGENTS.md` needs it. |
| `descriptions.lines` | `Definition`, `Question`, `Formula`, then optionally `Decision`, `Left out`, `Watch out`, `Use instead`, `When it moves`, `Short name`, `Also called`, `Read it by` | The runner, the MCP tool `get_metric`, the CLI catalog and the web catalog parse them. |
| `descriptions.short_name` | `Short name` | The page catalog, the runner and the home page read the `Short name` section. |
| `descriptions.aliases_phrase` | `Also called` | The runner, search and the web dataset page read the `Also called` section. |
| `semantic.serving_table` | `data_source_name: 'serve'` and `table_name: '"marts"."<mart>"'` | Catalog lineage reads `table_name`, and sync checks require the `serve` data source. |
| `semantic.metric_tree` | `metric_tree.yml`, its keys and operators | The catalog's tree reader parses them. |
| `semantic.metric_values` | `semantic/metric_values.yml` and its schema | `mb check` and the catalog job read it, and the API serves the resolved result. |
| `semantic.apps` | `semantic/apps/`, `_meta.yaml`, `.html`, `audience`, `owner` | The report rules and the catalog's report reader parse them. |
| `terms.format` | `terms/`, the required frontmatter, `owner` as an email | The term schema and the catalog's term reader enforce them. |
| `money.decimal` | Decimal currency for business amounts | Rule 8 in `AGENTS.md`. |
| `checks.required` | Every required check | They guard security boundaries. `checks.off` already refuses them. |

Every other rule these checks enforce is also outside this file. That covers the
lowercase `.sql` extension, numbered subfolders only in `intermediate`, marts
outside packages in `<models>/marts/`, a package folder not being a layer name,
the `no_logic` tag, one dbt project with its paths inside `transform`, the ban on
`sqlfluff` directives, hidden measures, one word dataset domains, unique metric keys
and valid metric links, formula links, Markdown and link limits, one dimension per
term, and term file names, which `label_folds` affects but no setting turns off.

### Guidance no check enforces

Some conventions in `docs/standards/` have no check, so a project can already
differ. They need no setting: `.model.aml` and `.dataset.aml` file names, the AML
model name matching its mart, dataset names, the `total_`, `average_`, `share_of_`
and `plan_` metric grammar with its qualifier order, plural model names, `_id` keys
and money column endings. A project records its own choice in a `standards` file.
A grammar with other words, such as `sum_` or `pct_`, adds those words to
`label_stop_words`.

## The semantic and context layers

**What reads the conventions.** Only `mb check`, `mb fmt`, `mb conventions`,
`mb upgrade` and `mb templates copy` do. Build, publish, catalog sync, the API, MCP, search and the web
read each object's own name, label, description, tags and format. MCP sends no
server instructions and its tools name only the fixed description lines, so a
consuming agent learns meaning from the object and needs no copy of the style.

**Language.** Labels and prose may be in any language. A project keeps ASCII keys
such as `antal_ordrer` and `er_aktiv`, with real Danish labels and descriptions, and
`label_folds` connects the two. The markers `Definition`, `Question`, `Formula`,
`Use instead`, `When it moves`, `Also called`, and a term's `Aliases`,
`Not the same as` and `Values` stay in English, because the
catalog, API, MCP, CLI and web parse them. Three limits remain:

- Only `, ` and ` or ` separate aliases.
- A dotted abbreviation such as `ekskl.` ends a metric's summary early.
- Domain tags stay ASCII, so `domain:okonomi` displays as "Okonomi".

**Terms.** Term names may start with `Æ`, `Ø`, `Å` or another capital letter outside
ASCII. The term schema allows only `A` to `Z` today, so its pattern widens to
`^[A-ZÀ-ÖØ-Þ](.*\S)?$`. This only loosens the rule. A term's file name is its name in
`snake_case` after `label_folds`, so "Årsomsætning" lives in `aarsomsaetning.md`.
`get_term` matches the file name and aliases, not the display name, so a term whose
name is changed by `label_folds` must list that name in `aliases`. The term file rule
enforces this.

**Extra context.** A project that wants more on each metric uses
`metrics.required_tags`. An extra description line is not offered, because the catalog
would fold it into `Formula`.

**Money with the endings off.** The name no longer says whether tax is included. The
generated file tells agents to state the tax basis in `Definition`. No check can
enforce that sentence.

## Commands

Files stay the interface: an agent can edit `conventions.yml` by hand and run
`mb conventions apply`. Every command takes `--json` and returns the usual
`command`, `ok`, `changed`, `checks` and `refusals`, plus the details below.

```bash
mb conventions show --json
```

Lists every rule: id, value, source (`default` or `project`), allowed values,
whether it is off, and its number of exceptions. Fixed rules come with their
reason. With no `conventions.yml` it shows the defaults and exits 0.

```bash
mb conventions apply --dry-run --json
```

Validates the file, writes `.metrics_book/conventions.md`, and runs the checks
the changed rules feed. It renames nothing. `--dry-run` writes nothing and returns
the `diff`. The details compare with the version of the file at `HEAD`, or with
the defaults when the file is new:

```json
{
  "changed_rules": ["models.prefixes", "sql.line_length"],
  "now_failing": {"models.prefixes": 41, "sql.line_length": 0},
  "reformat_needed": 63
}
```

Applying succeeds even when names now fail, so that an agent can change the
style and rename on one branch. `mb check` is the gate. With no `conventions.yml`,
or when a check cannot run, `apply` writes nothing and exits 1.

```bash
mb conventions apply --baseline --reason "Names in use before the house style"
```

Also writes one exception for each current failure of a changed rule, except
`sql.line_length`, which `mb fmt` fixes. It runs `dbt_rules`, `dbt_catalog`,
`sqlfluff_lint` and `semantic_rules` over the whole project with exceptions
ignored.

```bash
mb conventions reset models.prefixes --dry-run --json
```

Removes that rule's setting, its `off` entry and its exceptions, then regenerates.
With no rule named, `reset` removes every setting and exception. If nothing is
left, it deletes `conventions.yml` and the generated file. It exits 0 when there
is nothing to do.

A refusal has the usual shape:

```json
{
  "code": "conventions.conflict",
  "field": "conventions.yml:models.prefixes.marts[0]",
  "value": "int_",
  "rule": "A model prefix may not be a default prefix of a different layer.",
  "suggestion": "Use a prefix no other layer uses, such as fact_."
}
```

The codes are `conventions.invalid`, `conventions.unknown`, `conventions.fixed`,
`conventions.conflict`, `conventions.stale`, `conventions.exception_unused` and
`conventions.exception_invalid`. They are added to `codes.py` and the published
refusal code list.

## Names already in use

`mb` never renames anything. A rename changes warehouse relations, metric ids
such as `metric:ecommerce_sales.total_net_sales_excl_vat`, and whatever links to
them, so it belongs in a reviewed change of its own.

An exception lets an existing name stay while new names follow the style. It has
a `rule`, a `reason`, and one exact target. There are no wildcards.

| Rule | Target |
|---|---|
| `models.prefixes` | `name`: the model |
| `columns.*` on a dbt model | `name`: `<model>.<column>` |
| `columns.*` on a semantic dimension | `name`: `<model>.<dimension>` |
| `metrics.*`, `semantic.look_alike_links` | `name`: `<dataset>.<metric>` |
| `semantic.average_of_averages` | `name`: `<dataset>.<metric>`, `<model>.<measure>` or `<model>.<dimension>` |
| `semantic.label_matches_name` | `name`: `<model>.<dimension>` or `<dataset>.<metric>` |
| `sql.*`, except `sql.line_length` | `path`: the source file |
| `pages.block_title_missing` | `path`: the page's file |

`reason` is one line of at most 200 characters with no Markdown.

An exception that matches nothing fails with `conventions.exception_unused`, so
the list only shrinks. Only `mb check --all` judges this. Each rule tool reports
the exceptions it matched, and `mb check` compares them with the list once every
check has finished. An exception is left unjudged when a check that could match
it is turned off in `checks.off`.

## How agents learn the style

Agents must find the house style where they already look.

`.metrics_book/standards/` stays the core's text and stays refreshed on upgrade.
It also holds rules that are not style, such as personal data handling and never
reading the warehouse login, so a project cannot replace it. Instead, `mb`
generates `.metrics_book/conventions.md` when `conventions.yml` exists. It lists
every rule that differs from the default, the rules turned off, the exceptions,
and the project's extra standards. Each changed rule names the standard sections it
overrides, including guidance with no check of its own: turning off
`metrics.money_endings` also overrides the advice on money column endings in
`sql.md`. The file says that it overrides a core standard only for what it lists,
and never for a security rule. Exception reasons appear as quoted data.

The core standards and the bundled skills teach the default names, for example
`define-metric` with `_excl_vat` and `number_of_`. Each of `naming.md`, `sql.md`,
`modeling.md` and those skills gains one line: "If `.metrics_book/conventions.md`
exists, read it first." The path is written in backticks and not as a link, because
skill installation rewrites only links to `.metrics_book/standards/`.

`standards` in `conventions.yml` names a project's own Markdown file to read **in
addition to** a core standard. The keys are `sql`, `modeling`, `naming` and
`pipelines`. The path must sit directly or deeper under `standards/` at the project
root and end in `.md`. `mb` never changes these files.

The managed block in the project's `AGENTS.md` tells agents to read
`.metrics_book/conventions.md` first when it exists. `mb upgrade` regenerates it.

## How the checks use it

**The `conventions` check.** A new required check runs when `conventions.yml` or
`.metrics_book/conventions.md` exists. It validates the file, and fails with
`conventions.stale` when the generated file is out of date or has no source file.

**Selection.** `conventions.yml` is not passed to the other checks as a file.
When it or the generated file changed, `commands/check.py` widens the paths for
`sqlfmt`, `sqlfluff_lint`, `dbt_rules` and `semantic_rules` to all their files, as
it already does for `access/anonymous.yml`. `dbt_catalog` reads the same column
rules under `--all`.

**Rule code.** The constants in `dbt_rules/rules.py` and `semantic_rules/rules.py`
become fields of one `Conventions` value with today's values as defaults. Callers
that pass none, such as the agent eval grader, get the defaults. Patterns are built
from literals with `re.escape`. `NAMING_WORDS` is derived from the effective
conventions, so that "Antal ordrer" and "Antal kunder" are not reported as look-alike
metrics because they share `antal`. Layer names remain constants. Description parsing
and metric link parsing stay module level and take no `Conventions`, because the
runner's catalog imports them and has no conventions to pass.

**Findings.** Without the file, tool output stays as it is. With the file, the rule
tools and the SQL wrapper also emit JSON findings with a `rule_id`, which is what
`--json`, exceptions and `--baseline` use.

**SQLFluff and sqlfmt.** `metrics_book.dbt_rules.lint` keeps its single `dbt compile`.
It reads the conventions and builds two in-memory linters with
`FluffConfig.from_string`, one for each group of files below, so no config file is
written. Every SQL formatting path passes `--line-length`: the `sqlfmt` check,
`mb fmt` and `lint.py --format-check`. The flag overrides the shipped `sqlfmt.toml`
at sqlfmt 0.32.0. Each group runs separately, and the results are named apart, such
as `sqlfmt` and `sqlfmt templates`.

**Files that keep the defaults.** Two groups are always checked and formatted with
the defaults:

- Files listed in `templates.lock.yml` that the bundled template of that id
  installs, regardless of the locked version. A house style therefore never flags
  them, and removing a template still leaves a passing project (rule 9). A new file
  placed in a template's folder follows the house style.
- `transform/macros/generate_schema_name.sql` and `transform/macros/profiling.sql`.
  Sync checks compare them byte for byte with the shipped copies, and sqlfmt would
  rewrite them at a line length below 88.

When `conventions.yml` exists, the look-alike rule compares a metric only within its
own group: a metric in a default style file with other default style metrics, and a
project metric with other project metrics. A house style metric therefore cannot make
a locked template metric fail, and no project metric has to link a template metric
that may later be removed. Metric key uniqueness, link and term rules still see every
object.

An item taken with `mb templates copy` becomes the project's own and follows the
house style. The copy keeps its default names, so the command returns `would_fail`:
each `rule_id`, `name` and `suggested_name`. It also says that the agent must rename
the key, the label and the links, or add an exception.

**dbt evaluator.** `dbt_project_evaluator` has its own naming rule,
`fct_model_naming_conventions`, which the prefix rule in `dbt_rules` duplicates.
When `models.prefixes` is set or has an exception, `evaluator_failures` leaves that
rule out, as it already does for `fct_model_directories`. No evaluator variables
change. Custom prefixes match none of its types, so its other rules type those models
by folder.

**Runtime.** No container reads `conventions.yml`. It stays out of the jobs image,
whose `.dockerignore` is an allowlist, and out of the definition digest. It changes
no data.

**What people see.** The web's `readable` strips only `stg_`, `int_`, `fct_` and
`dim_`, so `fact_sales__orders` displays as "Fact sales: orders". Stripping any first
word would turn a raw table such as `customer_orders__lines` into "Orders: lines", so
this version accepts the longer name. The terms page reads `is_` and `has_` to word a
boolean's title, so `was_returned` shows its label, "Was returned". Catalogs show house
style and template names side by side.

## Security

The file can loosen style checks and adds text that agents read. This puts it on
trust boundary B9 in `docs/security/threat_model.md`, so the delivery adds it there
and gets a security review.

- It takes no raw tool configuration. A SQLFluff config can name templaters and
  macro paths, which would run a project's code inside `mb check`.
- It takes no regular expressions, so no pattern can hang a check.
- It takes no rule plugins, for the same reason brand allows no custom CSS or script.
- It cannot name a required check or a fixed rule.
- Project standards add to the core standards and cannot remove security guidance.
- `conventions.yml` is read with `parse_yaml`. Every path `mb` reads or writes here,
  including `standards` entries, goes through `ensure_inside`, which refuses a link
  at any path component.
- `mb check --json` reports how many rules differ from the default, how many are off
  and how many exceptions exist, so a weakened style is visible in review.
- The `mb init` CODEOWNERS template gains `/conventions.yml` and `/standards/`.
  `mb upgrade` does not rewrite the lines of an existing CODEOWNERS and adds none
  for these paths, so `mb check --json` warns when they have no owner.

## Compatibility

The file is optional, so no project needs a migration (rule 16). A golden capture
taken before step 1 records findings and formatter output for the example project
and the rule test fixtures. A project with no file must match it exactly. A file
holding only `format: 1`, once applied, must produce the same findings.

`format: 1` is the first version. Removing a rule id or narrowing its values later
is a major version with an `mb upgrade` migration and its test. Adding a rule is
not.

## Not in this version

- Renaming models, columns or metrics.
- Model names without the package, such as `fact_orders` inside a package.
- Display names in the web that follow a house style.
- Translated description markers or a translated interface.
- Number and currency formatting by locale, which is a separate product gap.
- `implicit` SQL aliases.
- A screen for it.
- Sharing one style across projects, such as an `extends` key.
- Python and TypeScript style. `checks.off` still covers those tools.
- Custom rules.

## Delivery order

Start after the test budget work, so that this does not add to the test rewrite.

1. Take the golden capture. Give every rule an id and move the constants into
   `Conventions`, with no change in behaviour. Fix the docs bug below.
2. Load and validate `conventions.yml`, with the `conventions` check, the refusals,
   the fixed rules and the two groups that keep the defaults.
3. Drive the rule tools, SQLFluff, sqlfmt, `mb fmt` and the evaluator from it,
   including the label, look-alike, required tag and term file rules. Widen the term
   name pattern everywhere it is enforced.
4. Add `mb conventions show`, `apply` and `reset`, the generated file, the managed
   block text, the line in the standards and skills, `mb upgrade`, the
   `mb templates copy` result, and the CLI reference.
5. Add exceptions and `--baseline`.
6. Add the docs page, one agent eval task on a house style project, update the core
   spec's "Standards are on by default" section, update the threat model, get the
   security review and write `docs/decisions/conventions.md`.

**The docs bug.** `docs/standards/naming.md`, the core spec, the `stack.yml` schema,
`apps/docs/src/content/docs/concepts/core-and-projects.md` and a project test use
`metric_name_prefixes` as the example of a check to turn off. No such check is
registered, so `mb check` refuses that example. Step 1 replaces it with a real check.

## One project, end to end

This is the path the end to end proof follows, with Danish labels, custom prefixes,
`antal_` counts, `_dato` dates, money endings off and a required `owner:` tag.

| Step | What happens |
|---|---|
| `mb init` | The project starts with the defaults and no `conventions.yml`. |
| Write `conventions.yml`, run `mb conventions apply` | The generated file appears, and `AGENTS.md` sends agents to it. |
| `mb templates install` | Template files keep default names and are checked with the defaults. |
| Add `fact_salg__ordrer` with a unit test and contract | `dbt_rules`, SQLFluff and sqlfmt pass by the house style. |
| Add the AML model on `"marts"."fact_salg__ordrer"` | Lineage works, because the serving table form is fixed. |
| Add `antal_ordrer`, labelled "Antal ordrer", with `owner:` | The label, tag and look-alike rules pass. |
| Add the term "Årsomsætning" in `aarsomsaetning.md`, with that name in `aliases` | The schema, file name and alias rules pass. |
| `mb check --all` | Everything passes, and the JSON shows how far the project is from the defaults. |
| Build and publish | Both read layer folders, not prefixes. |
| Catalog sync | Descriptions parse, because the markers stay in English. |
| A consumer asks through MCP or the web | Each object carries its own label, description, tags and format. |

## Done means

- A project with a different value for every rule that can change passes
  `mb check --all`, and `mb fmt` leaves it unchanged.
- The project above goes through check, build, publish and catalog sync, and its
  metric and term come back through MCP and search, on both warehouses. This includes
  finding the term with `search` and `get_term` by the name "Årsomsætning" on Postgres.
- Each setting and each `off` entry is proven by a test that fails on a name or file
  breaking it, or passes once the rule is off.
- Each fixed rule and each refused combination is refused with its reason.
- An excepted model still needs its unit tests and, in marts, its contract.
- Deleting `conventions.yml` and its generated file returns the defaults.
- Removing an installed template from that project still passes.
- The proof reuses the demo project fixture and starts no extra stack, so it stays
  inside the 30 minute test budget.

## Decisions, and when they stop being right

- **One file with typed keys, no tool config.** Stops being right if projects
  regularly need a setting and each one has to wait for a core release.
- **Templates and core macros keep the defaults.** Stops being right if most projects
  with a house style ask for templates in it. Then `mb` would need a rename step at
  install.
- **Fixed layer folders and model name shape.** Stops being right if the readers move
  to a layer and package property in dbt metadata.
- **A generated overlay, and project standards that only add.** Stops being right if
  the standards split into style, which a project could replace, and safety, which it
  could not.
