# Quality score, labels and domains

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you label a resource, declare a domain, change who reads a dataset or raise a quality score.

### Quality score

Every metric, dataset, dbt model and source has a score from 0 to 100 over
documentation, ownership, tests and freshness, and every page one for saying
what it is for. Whether a page's blocks say what they answer counts only in
`mb check` and `mb quality --local`: the api's score and its gaps count no
blocks. When you maintain the project,
start from `mb quality --fixable --json`: it lists the gaps a pull request can
close, grouped by resource and ranked by what each adds to the project score.
Each check carries `code`, `field`, `value`, `rule`, `suggestion`, the `file`
to edit and `who` fixes it: `git` (you), `app` (a person sets the business
owner in the app) or `measured` (fix the data or pipeline). `--type`, `--area`
and `--fixable` narrow the list. `mb quality --local --json` scores the working
tree with no sign-in, so you see your change move the score before you merge;
tests, freshness and business owners show as not measured locally.
Before a pull request that changes blocks' `about:`, try the questions on
`mb dev`: `mb quality --questions --url <its address> --json`, signed in there
as someone who sees every page. It says for each question where its own block
came, or that it is not in the top 5: reword those, or give the blocks titles
that tell them apart. It asks no deployed stack.

Documentation follows a template per type. Without `documentation:` in
`conventions.yml` it is the core standard of the type: metrics in
`docs/standards/naming.md`, models in `docs/standards/sql.md`, datasets in
`docs/standards/modeling.md`, sources in `docs/standards/pipelines.md`, pages in `docs/standards/naming.md`. Each names its sections and where the
owning team, primary key and schedule are read; `mb quality --json` gives the
`suggestion` for each gap. The project may add a section,
for example `documentation: {metric: {sections: [{name: Accounting treatment,
applies_to: "unit:money"}]}}`, or turn a core section off with
`off: [Watch out]`. Turning off a required section is refused with
`conventions.required_section_off`. `block` is the sixth type: what a page's data
blocks write under `about:`, where `applies_to` also takes `block:<kind>`, such
as `block:table`. `mb conventions show --json` lists every type's sections.

### Labels

Labels organize resources: `shopify`, `marketing`, `sales`, whatever the team
groups its work by. They never open a dataset or decide masking; for access
use roles, domains and policy tags. `label:sales` is a topic; `domain:sales` decides
access. The text of `labels.yml` is readable
by every caller, the anonymous demo included, so write no secret or private
detail in it. Declare each label once in `labels.yml` with a
`description` and `applies_when`, then put it on a resource in that resource's
own file. `mb check` refuses a label `labels.yml` does not declare
(`labels.undeclared`).

Label a resource when you add or change it, and use the declared labels before
you invent one. Read `applies_when` in `mb labels --json` to choose. Add a new
label to `labels.yml` only when no declared label fits and the team would group
by it. Put each label where its format keeps it:

- dbt model, source, seed, snapshot: `config: {meta: {labels: [shopify]}}`, or
  `meta: {labels: [shopify]}` on the node. Never on a column, in
  `dbt_project.yml` (`mb check` refuses it) or in a SQL `config()` (not a slot).
- AML dataset, model, dimension, measure, metric: `@tag('label:shopify')`.
- Report or report folder: `labels:` in `_meta.yaml`. A folder's labels apply to
  its reports.
- Page, sync, alert, action, record type, term: a `labels:` key in its file.
- Pipeline: `"labels": ["shopify"]` in `pipelines/<name>/catalog.json`.

Edit with the commands instead of by hand. Each changes the resource's own file
and nothing else, all of it or none, and takes `--dry-run` and `--json`:

```bash
mb labels                                   # each label with a count per kind
mb labels show shopify --json               # the resources that carry it
mb labels apply shopify dbt_model:orders metric:ecommerce_sales.net_sales --dry-run
mb labels remove shopify dbt_model:orders
```

Name a resource as `kind:name`: `dbt_model`, `dbt_source` (`shop` or
`shop.orders`), `seed`, `snapshot`, `dataset`, `model`, `dimension`, `measure`,
`metric` (`dataset.metric`), `report`, `report_folder`, `page`, `pipeline`,
`sync`, `alert`, `action`, `record_type`, `term`. A refusal carries a stable
code: `labels.unknown`, `labels.unknown_resource`, or `labels.edit_unsafe`,
which means the file is written in a form the command cannot change without
touching anything else; edit that `labels` key by hand. Search, the catalog and
MCP `search` filter by `labels`. A template's labels carry `template:` in
`labels.yml`; removing the template removes them, except a label one of your
resources still carries, which stays as your own without `template:`.

### Domains

A domain names who answers for a part of the data and who may open it. A label
names a topic and never decides access; the two may share a name, as the label
`marketing` can sit on a sales metric. Declare each domain once in
`access/domains.yml`, with a required `owner` and `restricted` (default false).
The file holds no secret; every caller can read it.

- Who reads a dataset: `viewer` reads every dataset whose declared domain is
  not restricted; `<domain>_viewer` reads its own domain's datasets, restricted
  or not; admin reads all. A dataset without a declared domain is admin's
  alone. Declaring a domain `restricted: true` closes its datasets to `viewer`
  and to every other domain's viewer. Tags and labels open or close nothing.
  For now `restricted: true` closes datasets only: model surfaces (catalog,
  lineage, search, previews, profiles, test details, published SQL and MCP's
  model tools) close in phase 3, syncs in phase 4, and the transform job's
  recheck before publish is still pending.
- A `sensitivity:` tag is retired and refused
  (`access.sensitivity_tag_retired`) by `mb check`, `mb build` and the api
  start: remove it and set `restricted: true` on the dataset's domain.
- The project owns its copy of `access/policies`. A restricted domain needs
  the current `domain.yaml` and `dataset_readers.yaml`
  (`domains.policies_outdated`). `mb access policies sync --dry-run` shows the
  diff from the core's copy and lists datasets still tagged `sensitivity:`.
  Without `--dry-run` it writes every policy and policy test that differs,
  all or none, and keeps files the core does not ship. It refuses to replace
  a shipped file you changed (`access.policies_overwrite`) unless you pass
  `--overwrite <file>` for it, so carry your rules over from the diff first.
  `domain.yaml` is where you widen who opens a domain.
- `mb build` bakes each dataset's domain and every model's restricted domains
  into the api image (`catalog/model_domains.json`), and stops when a dataset
  exposes a model built on another domain's restricted one. The api refuses
  to start on a dataset domain the file does not declare.
- A restriction travels along `ref()`, `source()` and every relation a
  model's compiled SQL reads, so a name built in Jinja or a macro still
  carries it. A relation that is no dbt model or source table, in a model or
  an AML `@sql` fragment, is refused (`domains.unresolved_relation`): read it
  through `ref()` or `source()`. An `@sql` fragment reading another domain's
  restricted model is `domains.restricted_exposed`.

- A dataset: exactly one `@tag('domain:<name>')`. A metric: exactly one
  `@tag('domain:<name>[.<more>]')`, whose first part is its dataset's domain.
  The part after the dot is a topic, not a domain, and declares nothing.
- A term: optional. `domain: sales.orders` in a term file, or
  `@tag('domain:sales.orders')` on a dimension tagged `term`, lists it on the
  Terms page under the folder of the metrics with that path. It never decides
  access: everyone signed in reads every term file, whatever domain it names.
- A dbt model, seed or snapshot: optional. Its dbt `group`, set on a folder with
  `+group: <name>` in `dbt_project.yml` or on one model, names a declared domain.
- A raw table: optional. `config: {meta: {domain: <name>}}` on its dbt source
  table or source. A table's own domain never lifts its source's restriction.
  `meta.domain` on a model or column is refused (`domains.misplaced`).
- `mb domains sync` writes the dbt groups into `_groups.yml` in the first of the
  project's `model-paths`; `mb check` refuses a copy that differs
  (`domains.groups_stale`). Never edit that file by hand.

```bash
mb domains                      # each domain with its owner, restriction and counts
mb domains show sales --json    # what is in it and which roles open it
mb domains sync --dry-run       # the _groups.yml diff; without the flag, write it
```

`mb check` refuses an undeclared domain with the nearest declared one
(`domains.undeclared`), a dataset without one (`domains.dataset_missing`), a
metric outside its dataset's domain (`domains.metric_mismatch`) and a dataset
that exposes a model built on another domain's restricted one
(`domains.restricted_exposed`). A dataset model's `table_name` resolves by
alias, quoted form and any case; one that resolves to no dbt model or source
table, a query model included, is refused (`domains.unresolved_model`), and so is
a model that reads a restricted table by name instead of `source()` or `ref()`
(`domains.literal_restricted_read`). With a restricted domain, a project dbt
cannot parse fails the check (`domains.manifest_unavailable`). `mb check` lists
every dataset, metric, model and raw table whose domain changed since the merge
base as a `domains.changed` finding, which never fails, so a move shows in the
pull request. Removing a template keeps each template domain your resources
still name, as your own entry in `access/domains.yml`. Declaring or changing a
domain is a reviewed change: `access/` has code owners.
