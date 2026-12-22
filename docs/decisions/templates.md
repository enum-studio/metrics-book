# What installing a template does to a project's dbt project

**A template's dbt files are copied into the project's own dbt project, as plain
files that behave as if the organisation had written them.** The template brings
no `dbt_project.yml` and no `packages.yml`, and its models are not a package: they
have the project's package name, the project's layer schemas and the project's dbt
ids (`model.acme.fct_orders_base__orders`). Martin's direction, 2026-10-27: "We
don't want to install it as packages. We want this to behave as if copying things
from the template in, so they behave the same way that any other model ... would
behave." The AML was already copied this way; dbt now matches it.

Where the files go (`template.yml` parts `dbt_models`, `dbt_tests`, `dbt_macros`):

| Template source | Project |
|---|---|
| `transform/models/<package>/<layer>/` and `models/sources/` | `transform/models/templates/<id>/...` |
| `transform/tests/` | `transform/tests/templates/<id>/` |
| `transform/project_macros/adapter_id.sql` | `transform/macros/adapter_id.sql` |
| `transform/macros/` (only what this template needs) | `transform/macros/templates/<id>/` |

Model names do not change, so the AML, the served names and every metric stay
the same. `mb check`'s layout rule reads `models/templates/<id>/<package>/<layer>/`
as it reads `models/<package>/<layer>/`.

## The project's own dbt files

`mb init` writes what every model needs, so it applies alike to the
organisation's models and to copied ones:

| File | What it holds |
|---|---|
| `transform/dbt_project.yml` | The name, the profile, the `indirect_selection: buildable` flag and the profiling `+pre-hook`. No line names a package or a template |
| `transform/macros/generate_schema_name.sql` | A model's schema from its layer folder (below) |
| `transform/macros/profiling.sql` | `start_profiling`, the runner's DuckDB profile hook |
| `transform/packages.yml` | `dbt_project_evaluator` at the version `mb check` runs (`EVALUATOR_VERSION`) |
| `transform/package-lock.yml` | Git commits for known package versions and their transitive dependencies, from the core pin table |

Install and remove touch these as follows:

| File | Install | Remove |
|---|---|---|
| `transform/dbt_project.yml` | Not touched. Install refuses a project without it and says `mb init` writes it | Not touched |
| `transform/packages.yml` | Gains `- package: <hub package>` and its `version:` for each hub package in `template.yml` that the project does not list, or is written with them alone; the lock records `edits: [hub_package:<package>@<version>]` for each entry added | An entry goes only when the lock says install added it, in the shape install wrote it, and while no other installed template calls the same package. The file goes when nothing is left in it |
| `transform/package-lock.yml` | Rewritten with known Git pins and the new declarations hash | Rewritten with known Git pins and the new declarations hash |
| `dbt_packages/` | Not touched: the repository ignores it | Not touched |

- **A line the organisation wrote is theirs.** A package the project already
  lists, at any version, is not added and not recorded, so remove leaves it. An
  entry whose version the organisation changed since install is left too.
- **While another template calls the package**, remove hands the recorded entry
  to that template's lock entry, which takes it out when the last of them goes.
  A template the library lacks might call it, so it counts.
- **The lock holds reviewed package inputs.** Init and template edits keep Hub
  declarations and write Git locks from the core table. Unknown packages stay a
  human review. A template never records this lock in `templates.lock.yml`.
  For a sync image built through `mb build`, every installed dbt package is a
  Git commit named by a full SHA-1 in a lock covered by the reviewed digest.
  Changing package files needs a lock change and fresh review. Known package
  versions also match the core table. Known packages at versions outside the table
  use their known repository and a full revision reviewed by a person. A SHA does not prove that a commit is safe.
  For unknown packages, it does not prove membership in the repository's history.
  `mb packages lock` previews or atomically writes the same pins. Malformed locks
  and missing declaration variables refuse before any template edit lands.
  Builds refuse lock rewrites and verify installed project names and HEADs
  against the lock before removing Git metadata. Private Git is unsupported.
  Package symlinks, lock subdirectories and unrelated dependency entries refuse.
- **dbt-project-evaluator is `mb check`'s, not a template's.** It is in the
  `packages.yml` that `mb init` writes. The evaluator check parses the project
  first: with no models (after the last template is removed) it passes without a
  build; with models and no evaluator package it gives one finding on
  `transform/packages.yml` naming the line to add, at 1.4.1, the last release for
  dbt-core 1.x (`EVALUATOR_VERSION` in `metrics_book/dbt_rules/evaluator.py`).
- **Warehouse schemas are the runner's.** Remove deletes files and adds an explicit
  `warehouse_drops.yml` entry for review. The runner applies that list after a
  successful chain, never `mb` itself.
  The layer schemas stay, since the organisation's own models build in them too.

The end-to-end test `test_removing_the_template_leaves_a_project_that_passes_every_check`
(`stack/e2e/test_end_to_end.py`) removes the template from a copy of
`examples/ecommerce/` and runs `mb check --all` on what is left.

Stops being right when a template needs more of the project's dbt files than a
hub package entry, such as a `vars:` block or a seed path in `dbt_project.yml`.
Then install gains an edit for it, recorded in the lock the way an entry is, and
the table above gains a row.

## A template's look is put on, never installed

**`mb templates install` leaves the template's look out, and `mb templates look <id>`
puts it on.** Real projects install the same template the public demo does, and a
project's brand is its own. The look is `templates/<id>/look/`: `look.yml` with the
`brand` and `palette` keys of stack.yml, and the files that go with them under
`brand/` and `palettes/`.

- The command refuses a project with a brand of its own and never overwrites a file.
- Once put on, the look is the project's, as an item from `mb templates copy` is:
  `templates.lock.yml` does not list it and removing the template keeps it.
  `mb brand reset` takes it off and leaves the palette file and the font
  licences, which a person deletes.
- The public demo may wear this exact look or the default brand. The anonymous
  check compares both, so the look had to ship in the wheel.
- The check compares `palette:` and `palettes/` since the look shipped, which it
  did not before. An anonymous project with a palette of its own now fails
  `mb check`: it takes the look, or removes the palette. No migration does this,
  because only the owner can say whether that project should stay open.
- `examples/ecommerce` wears it, and a test compares the two byte for byte.
- Fonts ship with their licence beside them. The sign-in picture is our own drawing.

Stops being right when a template ships more than one look. Then the command takes
the look's name.

## Layer rules: the schema from the folder, the materialization in the layer's yml

**A model's schema is the name of its layer folder, and its materialization is
set in the yml of that folder.** Neither is a line of the project's
`dbt_project.yml`, because dbt's folder config in `dbt_project.yml` matches the
path from its start, so a rule that reaches `models/templates/ecommerce/base_packages/orders_base/staging/`
names the template, and one for the organisation's `models/orders_base/staging/`
names its package. Two mechanisms were open, and each does one part:

- **Schema: `generate_schema_name` reads the folder.** It takes the first of
  `staging`, `intermediate` and `marts` in the model's path below `models/`, for
  a model of the project itself. Another package's models, such as the
  evaluator's, and a model outside the layer folders keep dbt's naming. A mart's
  schema is the warehouse's to decide as before (`marts` on duckdb, where the
  Parquet files are the run's own; `marts__<run>` elsewhere). This is dbt's own
  hook for naming and covers every model with no line of config.
- **Materialization: the layer's properties file.** dbt has no folder-wide config
  in a properties file, so each layer yml opens with an `anchors:` block (a
  top-level key dbt reads for this) holding the layer's `materialized` and the
  tag, and each model there says `config: *layer`, or `<<: *layer` inside a
  `config:` that has more. Staging is `view`, intermediate `table`, marts
  `external` on duckdb and `table` elsewhere (`{{ target.type }}` renders in a
  properties file).

Considered and left: a line in `dbt_project.yml` for each package, which every new
package and every template would have to add; and a custom materialization that
reads the folder, which is a mechanism of our own where dbt has the config.

Stops being right when dbt can set config for a folder by a pattern in
`dbt_project.yml`, at which point the anchors go and the project's file holds the
three layers. Also when `mb check` must refuse an organisation's model whose
materialization does not match its layer: today the layer yml is a convention of
the standard (`docs/standards/sql.md`, Layers) and no check reads it.

## The label travels with the files

Every copied model, source, test and unit test carries the dbt tag
`template:ecommerce`, set in the copied file itself, so it survives with no
template block in the project's `dbt_project.yml`, and none of the organisation's
nodes carries it:

| Resource | Where the tag is |
|---|---|
| model | the layer's `anchors:` block, merged into its `config` |
| source | `config: tags:` on the source |
| generic test | `tags:` on the column it tests, which dbt gives its tests; a test on a whole model or table has `config: {tags: [...]}` |
| singular test | `{{ config(tags=["template:ecommerce"]) }}` first in the file |
| unit test | `config: {tags: [...]}` |

`--select tag:template:ecommerce` selects the template. The lock lists every
copied file with its hash, as before.

## Rule 16, the project format

A project made before this change has no layer rules in its `dbt_project.yml`.
No project outside this repository exists yet, so no `mb upgrade` migration is
written: `examples/ecommerce/` is regenerated. Install refuses a project without
`transform/dbt_project.yml` and says so. When the first project outside the
repository exists, a change to the files `mb init` writes under `transform/` is a
change to the project format and needs its migration and test.

Every project's committed `transform/package-lock.yml` depends on dbt's
`_create_sha1_hash` and `dbtPackageDumper`, including projects without a template.
A dbt bump that changes the hash invalidates every existing declarations lock.
A bump that changes the dumper also changes the bytes trusted by anonymous access.
Either change requires an `mb upgrade` migration that regenerates the lock while
preserving reviewed package commits, with a migration test under rule 16.

## A part is a folder or one file

**A part of `template.yml` names a folder, or one file that lands in the
part's destination by name.** The metric tree is the one file:
`semantic/metric_tree.yml` goes to `semantic/metric_tree/templates/ecommerce/metric_tree.yml`
(`Template.files` in `templates/library.py`; the test is
`test_a_part_may_name_one_file_which_lands_in_its_destination_by_name`).

The tree sits in `semantic/` beside files that belong to the core's checks and
not to a project: `metric_tree.schema.json`, `golden_queries/` and
`scripts/dev_anfra.py`. A part for `semantic/` as a folder would install them
all. Naming the file installs only what a project reads, and the lock records
that one file.

Stops being right when a template needs a folder with some of its files left
out. Then a part gains an exclude list, and single files go back to being
folders.

## Golden queries are not installed

**A template's golden queries stay in the core and never reach a project.** The
folder `semantic/golden_queries/` has no part in `template.yml`, and
`examples/ecommerce/` holds none. Each query's answer is a number on the dev
build (seed 42, scale 0.1, last day 2026-10-24). On a project's own data the
answer would differ and the test would fail for a reason that is no fault.

The core runs them: the `template_semantics` check proves the metric tree and
every golden query on the dev build, in `mb check --all` only, because the
build takes about half a minute. It applies where a `template.yml` sits beside
the semantic root, which is the core's `templates/`.

Stops being right when a project writes golden queries of its own for its own
metrics. Those live in the project and are not the template's.

## Warehouse drops require an explicit reviewed list

This replaces both dlt-plus-run-history ownership proofs and removal inferred
from the previous manifest's template-tagged views. Those records remain
diagnostic evidence, not permission to drop. The warehouse owner has broader
DROP power than the runner's reviewed list permits. Project branch protection
and required reviewers must protect that list; mb init does not install them.
Entries use quoted RESTRICT drops, never CASCADE, one transaction per entry.
The app history write is separate, so a committed drop can have uncertain app
evidence. A later pass records absent objects as applied.

Decision, 2 November 2026: ownership inference from manifests, tags, dlt loads
and run history is removed. Only `warehouse_drops.yml` authorizes prune. The
optional file is project format 1; an older project without it drops nothing.
The list is not a template file and carries no template label.

Remove records raw pipeline schemas and exact staging/intermediate objects from
`warehouse_objects.json`, a checked inventory shipped by the template and kept
current by `sync_assets.py --check`. A real manifest test checks these names on
both warehouses. The installed lock limits which inventory entries can be
nominated. Files retained by another template, a copied pipeline's remaining
files, and models still built are excluded. Literal project aliases are resolved from dbt config and model properties.
Custom schema macros or dynamic naming refuse automatic relation naming: use `--keep-data` and write the reviewed list by hand.
`--dry-run` includes the list's diff. `--keep-data` writes no entry. Removal
records each entry's exact id and content digest under `drop_entries` in
`templates.lock.yml`, even after the template itself is removed. Reinstall
cancels only recorded entries whose content is unchanged, when it brings the
sample back. Edited and unrecorded entries stay and are reported. An id prefix
never authorizes cancellation. Install keeps the sample's entries while the
lock says `sample_removed`.

Prune ignores all objects outside the list. Entries are independent and one shot
by ID. DuckDB and Postgres apply an entry atomically in one transaction. A cloud
warehouse has no transaction across drops: a failed drop leaves earlier drops
done, and the next run re-plans the unapplied entry. A nontransactional retry
may only narrow the latest recorded remaining statements. Missing, malformed
or in-flight progress blocks retry. A warehouse-clock cutoff recorded before
the first drop refuses newer tables and views. BigQuery keeps empty datasets.
Snowflake keeps schemas for a person to inspect and drop manually. Both drop
`_dlt_version` last among tables to preserve retry authorization. See
[the warehouse decision](warehouses.md#retain-schemas-when-pruning-snowflake).
Missing objects count as done. Blockers remain visible in ops top
and retry on subsequent chains. Restore can lose the applied-ID history and
allow reapplication; inspect the list when restoring. A listed table includes
any person's added columns and rows. Retained serving dependencies, current
manifest references, compiled SQL text matches, installed pipelines, RESTRICT
constraints and unknown raw tables keep the whole entry waiting. dlt metadata
never authorizes a schema that the git list did not name.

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
Prune does not read semantic models: anfra cannot reach raw or staging schemas
(`warehouse_reader` is denied access to `staging` and `raw_probe`, and
the worker's serving files hold only the marts, as tables and as views).

Stops being right when reviewed git is no longer the authority for warehouse
deletion, or project naming becomes dynamically resolvable without a warehouse.

## Staging contracts

Decisions, 3 November 2026.

1. **Metrics Book ships one adapter, the sample.** Shopify, Google Ads and
   Meta are dlt's [verified sources](https://dlthub.com/docs/dlt-ecosystem/verified-sources/),
   so a project's agent adds them and writes staging models that fill the
   template's contracts (Martin, 3 November 2026). See dlt's
   [verified source code](https://github.com/dlt-hub/verified-sources), licensed
   under Apache-2.0. Stops being right when an organisation cannot get a source
   from dlt and many projects need the same mapping.
2. **The sample leaves with one flag, `remove --sample-only`, and there is no
   `--source`.** A contract unions every filler, so sample rows beside real rows
   give wrong numbers on every metric. By hand, the step means editing a lock
   that says not to, and the next install brings the sample back. With one
   adapter in the library, a list of adapters to choose from serves nothing.
   Stops being right when the library holds a second adapter.
3. **Two parts carry `sample: true`, and one flag in the lock keeps them out.**
   `Template.files()` keeps returning everything, so the inventory, the
   anonymous gate and `sync_assets.py` do not change. Stops being right with a
   second adapter, when per-adapter files, lock entries and inventories start
   to pay.
4. **A project-owned macro file lists which fillers feed each contract.** dbt
   captures `ref()` inside the macro at parse, an agent adds a source by editing
   one line, and the project's `dbt_project.yml` stays alone. Install and
   remove touch only the lines the lock records, under `edits`. Stops being
   right if dbt no longer captures those refs at parse.
5. **Each filler enforces its own dbt contract.** DuckDB coerces a wrong type
   through `union all`, so the contract view cannot catch it. Tried on DuckDB
   and Postgres on 2026-11-03. Stops being right if both warehouses reject the
   wrong type at the contract view.
6. **An adapter a project writes uses `adapter_id('<source>', '<column>')`; the
   sample keeps its raw ids.** Prefixes keep ids from two sources apart, null
   stays null, and each contract's `unique` test catches a clash. The helper
   lands at `transform/macros/adapter_id.sql`, outside `templates/`, with a
   hash in the lock. While installed, it is written and tracked like a template
   file. It stays when the fills file holds the project's own fills or text.
   `ad_spend` keeps the platform's campaign id to match order attribution, and its
   `ad_spend_sk` includes the platform. Stops being right if a source supplies
   a stable, globally unique id and the shared key is no longer needed.
7. **A filler reads one raw table, or reads base staging models when it needs
   more than one.** The evaluator refuses a model that joins sources, so the
   second staging tier joins already-separated base models. Stops being right
   if the evaluator allows these joins without weakening checks on other
   models.
8. **The evaluator exempts contract models and fillers from
   `fct_staging_dependent_on_staging` and `fct_root_models`, in `evaluator.py`.**
   These roles belong in the evaluator, so a project's `dbt_project.yml` stays
   unchanged. Stops being right if those rules can be scoped through model
   metadata alone.
9. **`mb check --all` builds missing raw tables empty from `sources.yml`.** A
   project with real sources has no rows on a throwaway DuckDB, but its models
   still need to build. Stops being right if checks build against the project's
   warehouse or another reliable empty-source setup.
10. **The template version stays 1, and a lock with no `fill:` edit stays
    valid.** An older project passes `mb check`, and `mb templates install`
    moves it forward. Stops being right if a contract change makes an existing
    project fail. The order discount code and refund line contracts lost
    `order_dlt_id` and `refund_dlt_id` before 0.1.0 was published (Nested data
    loads as JSON, below), so no released project held them, and the version
    stayed 1 (5 December 2026).
11. **`mb templates` never edits `secrets.yml`.** The sample has no secret, and
    a project's agent names its own, as `docs/security/agents.md` says. Stops
    being right with a shipped adapter that needs a secret.

## Nested data loads as JSON and dbt unnests it

Decision, 5 December 2026 (Martin): dlt only loads, and dbt does every
transformation. The sample source sets `max_table_nesting=0`, so an order's
`discount_codes` and a refund's `refund_lines` load as JSON columns on
`orders` and `refunds`, and the child tables `orders__discount_codes` and
`refunds__refund_lines` are gone. Their staging models keep their names and
unnest the lists with `unnest_json_array` and `json_value_text`, the core's
macros in `transform/macros/json_values.sql`.

- **Keys.** A child row's key is its parent's key plus its place in the list:
  `order_discount_code_id` and `refund_line_id` are surrogate keys of
  `order_id` or `refund_id` and `element_position`. The contracts lose
  `order_dlt_id` and `refund_dlt_id`; a code links to its order by
  `order_id` and a line to its refund by `refund_id`. Every number the
  template produces is unchanged; `refund_line_id`'s values change once, and
  are the same on every load from then on.
- **The macros belong to the core, not the template.** `mb init` writes
  `json_values.sql` into every project, so a project without the template can
  unnest its own sources, and removing the template leaves them in place.
  `mb upgrade` writes the file into a project an earlier core made, so the
  next `mb templates install` builds there. The file is core-managed like
  `generate_schema_name.sql`: `mb upgrade` rewrites a project's copy to the
  core's version, and a sync refuses with `project.unusable` (field `model`,
  the file as value) while the copy differs. A project changes behaviour in a
  macro of its own with another name. `mb upgrade` refuses, before it writes
  anything, when another file under `transform/macros/` defines a macro named
  like one in the core file, and suggests renaming or deleting it.
- **A value that is not an array fails.** `unnest_json_array` gives no rows for
  a SQL null or an empty array and fails the query, naming the column, for any
  other JSON value, JSON null included, the same on every warehouse. Before,
  an object or scalar gave no rows on DuckDB and BigQuery, one row per key on
  Snowflake and an error on Postgres. `json_value_text` is for scalar values.
- **No `mb upgrade` migration.** An existing project keeps the template files
  it copied, with their child tables and dlt keys, and builds as before. The
  change reaches it only when `mb templates install` copies files it has not
  edited. A project's own filler for the order discount code or refund line
  contract then fills `order_id` or `refund_id` in place of `order_dlt_id`
  and `refund_dlt_id`.

Stops being right when a source's nested data is too large to load as one
JSON value per row, or a warehouse reads JSON too slowly for staging to unnest
it on every build.

## Removal keeps formatted files passing their formatter

Decision, 25 November 2026: rule 9 takes priority within the collection removal
edited. Before removing template content from an existing project file, check
that file with the formatter and settings used by `mb fmt`. If it passes, format
the removal edit and keep only changes within the edited node. Every byte outside
that node stays unchanged. A flow collection can therefore reflow after an entry
leaves it.

A file that did not pass before removal keeps its existing formatting. Removal
still takes out the template content and returns a warning naming the file with
`mb fmt` as the suggestion. Ignored files follow `mb fmt`'s ownership policy.
Formatter failures refuse the command through its existing atomic write path.
The original file determines eligibility; ignored atomic staging must not make a
file look formatted. Formatting runs after the removal's project edits and lock
changes, using the shared formatter planner.

Stops being right when a formatter cannot keep its changes within the edited
node. Then removal refuses instead of rewriting other project content or leaving
a previously formatted file failing its formatter. Add a narrower formatter
operation before changing that boundary.

## The report numbers now live on pages

The eight sample reports open with four headline metrics. Their trends and
breakdown tables use the same governed measures as the original reports.
The template test reads the retained HTML fixtures and checks each measure
has a home in a page. The report pages respect the selected period.

| Former report | Page | What the reader can investigate |
|---|---|---|
| `executive/flash.html` | `management/overview` | Sales and orders against plan, what moved net sales, and sales by channel, country or customer type |
| `executive/profit.html` | `management/profit` | The walk from gross to net sales and the costs between net sales and expected contribution |
| `acquisition/acquisition.html` | `management/acquisition` | Spend, attributed returns and traffic costs by platform or channel, one table with a switch |
| `customers/retention.html` | `management/retention` | Repeat purchasing and a retention heat table by first-order month and months since |
| `site/funnel.html` | `management/funnel` | Steps to purchase by device or traffic channel, one table with a switch |
| `operations/operations.html` | `operations/performance` | Delivery performance, support channels and reasons for returns |
| `products/inventory.html` | `products/inventory` | Period-end stock, its value by month, stockouts and estimated lost sales by category |
| `products/merchandising.html` | `products/merchandising` | Product and category sales, pricing and returns, one table with a switch |

The orders table links each order to its entity page.
Products have an entity page with record history. The order statement is
printable. The guide includes the equation, area cards, metric explanations,
naming and glossary. The inventory page uses a level 2 `step_chart`
drawing for the stock value at each month's end, a level that holds, because the
built-in trend draws a slope between observations. Queries remain in the built-in trend. The labelled script is a
`blocks` template part, hashed in the lock and removed with its page. Two more
scripts follow the same rule: `bullet` draws a month against its plan and its
variance (overview, profit, acquisition, retention), and `net_sales_walk` draws the walk from
gross to net sales (profit) and what moved net sales on the comparison period
(overview). Sales are flows, so the built-in `waterfall`, which needs a balance
on one day, does not fit them. The walk draws `kpi_tiles`, so its totals and its
comparison are the page's, the same as the tiles above it. It drew a trend by
month until 0.5.33, which compares with a year earlier whatever the page
compares: on 22 December 2026 the public demo's overview showed net sales up
51% in the tile and slightly down in the walk, under the name Previous period.

Four pages are there to act on, not only to read:

| Page | What the reader decides and does |
|---|---|
| `products/reorder` | Chooses the weeks of stock to hold, sees what to order per product and saves the number |
| `management/areas` | Sees on a street map what each city buys, how much it spends per order and what it buys more of than the rest, and opens a city at `management/area/[city]` |
| `operations/deliveries` | Sees which cities get late parcels, worst first, and opens a city at `operations/city/[city]` |
| `operations/follow-ups` | Works through the failed and late orders and saves a status on each |

They are pages and not HTML apps because an HTML app can neither save nor open
another page. The planner is a `custom` block, `blocks/reorder_planner.js`: it
works out the units per size, so a size that sold out is not hidden by the
sizes that did not. An anonymous visitor reads all four. The host gives a
custom block the names of the actions its reader may run, so the planner leaves
out its Save button where the API would refuse the save. The map shows cities,
not stores: the sample shop has three stores, too few to need a map. An order
carries its city's centre and never an address.

## Removing the page application

Pages, actions, records and alerts carry a template comment and a file hash.
The shell contribution uses labelled groups and filters, recorded as structured
edits in the lock. Removal leaves project-owned shell entries unchanged and
refuses a surviving page reference to a removed metric. The report resource
kind, project report route, report frame and preview job remain supported.
The eight old apps now live only under `stack/testkit/fixtures/reports/ecommerce`
for tests of that retained report contract. Their pinned preview assets remain
because these security fixtures still use them. No released project exists,
so this template change stays in format 1 and the example is regenerated.

The customer-note publishing demonstration is a shared test fixture, including
its declaration and dependent dbt models. Only the main and sample end-to-end
groups install it into disposable examples. The shipped example contains only
template-owned record declarations, so removing ecommerce leaves no declaration
pointing at a removed dimension. Removal still preserves project-owned files.
