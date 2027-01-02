# The semantic layer on anfra 0.14.2

**We define each metric in one dataset, over reusable model measures.**
This is our ownership rule, not an anfra limit. Standalone `Metric` objects
and `Dataset ext = base.extend({ metric gmv: gmv })` can share a metric.
One owner keeps domain access, catalog keys and metric links unambiguous;
other datasets reuse its model measures instead of publishing another copy.

The audit reran the 2026-10-25 probes on 2026-11-02 against the pinned
`ghcr.io/holistics/anfra:0.14.2`: `@md` descriptions are refused, `show`
exposes no tags, a two-way relationship loop fails every query, `percent_of_total`
returns 0 to 1, and `relative_period` shifts only its named date field as
recorded below. [amql.org](https://amql.org/) states no version and never
names anfra. The pin, `anfra validate` and queries against the marts decide
what works. Rerun these probes at the next pin change.

## The AML anfra accepts

The spec's first example of a metric (Semantic layer) was written before
anfra was tried, and two things in it do not compile:

| Written | anfra 0.14.2 | So |
|---|---|---|
| `@tag(...)` after a metric's properties, inside its block | "Expected a statement or '}'" | Tags go on the lines before the field: `@tag('unit:money')` then `metric ... {` |
| `description: @md ... ;;` on a metric | "Incompatible property 'description' of 'Metric'" | A description is a string: `'''` for several lines. anfra strips the common indent (`anfra show`) |
| Standalone `Metric` plus `Dataset b = a.extend({ metric gmv: gmv })` | Validates and answers | Supported; our one-owner rule still uses measures across domains |

What does compile, and the template uses:

```
@tag('domain:sales')
@tag('unit:money')
@tag('template:ecommerce@1')
metric average_order_value_excl_vat {
  label: 'Average order value excl VAT'
  type: 'number'
  format: '[$€]#,##0.00'
  description: '''
    **Definition:** What customers spend on items in one order, on average, before refunds.
    **Question:** Do customers spend more each time they order?
    **Formula:** [Net sales before refunds](/catalog/metrics/ecommerce_sales/total_net_sales_before_refunds_excl_vat) divided by [Orders](/catalog/metrics/ecommerce_sales/number_of_orders).
    **Left out:** shipping, VAT, gift cards, cancelled orders, test orders
    **Watch out:**
    - Refunds are not taken off. It does not fall when an order is sent back.
    **Use instead:**
    - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): how many items customers buy at a time
  '''
  definition: @aql safe_divide(total_net_sales_before_refunds_excl_vat, number_of_orders) ;;
}
```

- A model may carry a `measure` with `hidden: true`, and any dataset that
  lists the model can use it in a metric: `fct_orders_base__order_lines.total_net_sales_excl_vat`.
  A metric and a measure may share a name; anfra keeps them apart, the
  metric bare and the measure behind its model. Queried on the dev build
  below: the metric over the measure answers 24,984.96 for September 2026.
- Folders under `models/` and `datasets/` are fine: anfra reads every
  `.aml` file in the repo; `.model` and `.dataset` are our naming convention.
- `anfra validate` needs no warehouse and no network, and answers in under a
  second. It exits 1 on any diagnostic or report. `anfra query validate
  --dataset <name> '<aql>'` type-checks one query the same way.
- A dimension's `@sql {{ #SOURCE.column }}` is not checked against the
  table: a misspelt column compiles and fails only when queried. So every
  model is proven by a query, not by `validate`.
- anfra exposes no field's tags through `anfra show`, and they are only in
  the lineage diagram's nodes. `mb check` reads tags from the AML itself.
- `@md` descriptions are refused on models and datasets too, not only on
  fields. A `'''` description loses the smallest count of leading spaces
  of its lines; tabs do not count.
- `anfra show` leaves out a label or description that is empty or absent,
  and its YAML is not always YAML PyYAML reads (a description that starts
  with a blank line). `semantic_rules` reads the AML itself
  (`semantic_rules/aml.py`) and gives each description as `anfra show` would.
- A model's description is the "### Description" paragraph of its mart in
  `marts.yml`, in one line, so the model files stay short.

## The catalog's AML boundary, 2026-11-02

The catalog and semantic rules read every `.aml` under `semantic/`. Only plain
`Model` and `Dataset` blocks are supported. `Metric`, `const`, `use`,
`PartialDataset`, `Module` and assignments such as `Dataset x = y.extend(...)`
are refused as `aml_form_unsupported`, even when anfra compiles them. A metric
defined elsewhere could be served without a catalog entry or any rule applied.
Write it inside a plain block instead. The long `RelationshipConfig` form gets
the same refusal; use `relationship(...)` inside a plain Dataset block.
The reader preserves both the third positional direction and the named
`direction` argument from the [relationship reference](https://amql.org/docs/reference/aml/objects/dataset/relationship).

The reader reads every `relationship(...)` entry or refuses it as
`aml_join_unread`; it never skips one, because a join it skipped would leave
the cross-dataset row guard and the catalog blind to it. It reads what anfra
0.24.0 accepts, probed with `anfra validate` and `anfra show` on the pinned
image: the operators `>`, `-`, `<`, `=`, `==`, `>=`, `<=` and `!=`, spaces
around a field's dot (`orders . country`), and `active` and `direction` as
positional or named arguments in any order, one trailing comma allowed. anfra
shows `>` as many_to_one and every other operator as one_to_one. Anything else
is refused with the suggestion `relationship(a.x > b.y, true)`. That includes the
six operators anfra 0.24.0 also accepts and the reader does not model: `+`, `*`,
`/`, `&&`, `||` and `|`. `anfra validate` refuses every other symbol tried (`%`,
`^`, `&`, `<>`, `->`, `=>`, `~`, `!`, `<=>`, `**`, `>>`, `<<`, `.`, `:`, `?`,
`=~`, `!~`, `++`, `--`). A bump of the anfra pin re-probes that fixed list
(`UNREAD_OPERATORS` in `row_policy_sources_security_test.py` holds the six), so
a new accepted operator shows as a failing probe, not as a join the guard skips.
This stops being right when the anfra pin changes what a relationship call may
say; probe the new pin and widen the reader by a reviewed change.

The guard also refuses a join end or a dataset model that names no Model the
reader read, a Model declared twice, and a dataset model with no `table_name` of
the form `schema.name` (`row_guard_model_unread`, field `relationships` or
`models`, the name as the value). It compares tables case-folded and unquoted,
so `"marts"."orders"` and `MARTS.ORDERS` are `marts.orders`. A `models:` list
holds words only; a quoted name is refused as `aml_form_unsupported`. A Model in a folder the reader skips (`target`, `logs`,
`dbt_packages`, `node_modules`, `.claude`, `.agents` and the other names in
`templates/generated.py`) and a model name in another case (`COUNTRIES.country`
for `Model countries`, which anfra 0.24.0 validates) both fail it. Production
anfra loads neither: its image's `.dockerignore` holds the skipped names and
anfra 0.24.0 does not load a `.AML` file (the image's `.dockerignore` still
lets one in, and the reader does not read it: a follow-up refuses a `.aml`
extension in another case). A plain anfra repo does load `target`, `logs`,
`node_modules` and `.claude`, so the guard does not rely on the image.

A standalone `Relationship <name> { ... }` block is read, in any `.aml` file of
the project, when a dataset lists it as `relationship(<name>, true)`. It is the
AML form of an interval-overlap join (`type: 'many_to_many'` with `match:`) and
of a composite-key join (extra `on { from: ... to: ... }` pairs); anfra 0.24.0
compiles both. The catalog lists a composite join as one relationship on its
first pair and does not list a many-to-many join, because the API's
relationship contract has no such cardinality; every column of both is still
checked. Neither reaches `row_joins`: the row rule plan checker
(`docs/decisions/row_permissions.md`) accepts only single-column many-to-one
equality joins, so a row-scoped plan that needs either is refused. This stops
being right when the API contract and the plan checker gain many-to-many and
composite joins by a reviewed change.

This policy stops being right when the catalog reads every served definition
and its tags from compiled output. `anfra show` emits YAML and `core.show` emits
JSON for datasets, their models and metrics, without field tags or SQL.
`core.lineage` adds cards with properties and tags. These are candidates for
replacing this reader; prove coverage before extending the hand-written parser.

The check, dev helper and production image copy the same semantic tree.
`semantic_roots.ANFRA_EXCLUDES` defines the exclusions; `sync_assets.py` writes
the production Docker ignore file. Generated folders, local anfra configuration
and secret-shaped files are excluded. Check and dev supply their own data source.

## Where things are

In the template (`templates/ecommerce/`), and where `mb templates install`
puts them in a project (`template.yml`):

| What | In the template | In a project |
|---|---|---|
| one model per mart | `semantic/models/<package>/<mart>.model.aml` | `semantic/models/templates/ecommerce/...` |
| one dataset per domain | `semantic/datasets/<dataset>.dataset.aml` | `semantic/datasets/templates/ecommerce/...` |
| reports | `semantic/apps/<report>.html`, listed in `semantic/apps/_meta.yaml` | `semantic/apps/templates/ecommerce/...` |
| term files | `terms/<term>.md` | `terms/templates/ecommerce/...` |

- Every model names `data_source_name: 'serve'` and `table_name:
  '"marts"."<mart>"'`: both warehouses serve each mart as a view of that name
  (`stack/runner/.../warehouses/__init__.py`, `SERVED_SCHEMA`,
  `DATA_SOURCE_NAME`).
- Every model and dataset of the template, every metric, and every dimension
  tagged `term` carries `@tag('template:ecommerce@1')`, since `mb templates
  copy` can copy a metric or a term on its own.
- **A `_meta.yaml` lists the apps of its own folder.** The reference host
  (`holistics/anfra-host-example`, `server/meta.ts`) reads one `_meta.yaml`
  at the root of `apps/`, with `folders` and `apps` keyed by path. Ours reads
  every `_meta.yaml` under `apps/`, each keyed relative to its folder, so the
  template's reports install and remove as one folder and never edit the
  project's own file. Each app gets our two keys: `audience`, a list of role
  names (Phase 4 checks them against the roles), and `owner`, an email; the
  template's carry `template: ecommerce@1` too.
- Sample-data labels ("Sample data:" before a dataset's label) wait for the
  catalog (Phase 8): from Phase 11 the same datasets serve a store's own data,
  so the label follows the installed adapter, not the AML.

## Metrics and measures

- **Reusable aggregations over a model's own columns are measures on that
  model**, `hidden: true`. A measure that backs a metric of the same
  calculation has the metric's name; one that is only a part of others is
  named by the same rules (`total_number_of_sold_items`).
- A calculation that reads another model belongs in the dataset, following
  [AQL placement](https://amql.org/docs/aql/writing/where-to-define-aql).
  Full-price sell-through aggregates full-price returns there instead of
  hiding an order-lines reference on the variant-days model.
- **Every metric is in exactly one dataset**, the one its `domain:` tag
  names. A ratio that needs another domain's number (MER needs net sales and
  marketing spend) lists both marts' models in its dataset and divides their
  measures. `mb check` refuses a metric name defined in two datasets.
- Filters that define a metric ("sold", "placed") are inside the measure,
  so every dataset that uses it gets the same number.
- **Every dataset carries `@tag('domain:<domain>')` on the dataset itself**,
  besides the tags on its metrics. Cerbos reads a dataset's tags (Phase 4),
  so a `<domain>_viewer` role reaches the datasets of its domain and no
  other. A restricted domain (`restricted: true` in `access/domains.yml`)
  closes a dataset; the retired `sensitivity:` tag is refused.
- A measure over a mart that mixes units in one column (`total_target_value`
  holds money and counts, one plan metric per row) is filtered to one
  `metric_name` before it is summed, so no metric adds euros to orders.
- A share of a whole carries `@tag('unit:rate')`, like any other rate.

## One short template describes every metric

From 2026-12-27. Definition, Question and Formula are required: what the number
is, what it answers and how it is calculated. Eight optional sections follow,
each with one job (`docs/standards/naming.md`), so a fact has one home. Why,
and the page built on the sections, are in
`docs/specs/2026-12-27-metric-page-and-template.md`. The four metric tags keep
their values and requirements.

Stops being right when an agent needs documentation that no section can express
clearly, or when two sections keep getting the same fact. Add, merge or drop a
section only after a concrete case proves it, as a new project format with an
`mb upgrade` migration.

## Metric links and Markdown, 2026-10-29

Martin chose `[[metric_key]]` links because a web of metrics helps people
and agents navigate, understand context and search by meaning. Keys survive
label renames. A metric's sections are Markdown,
each once, in order and non-empty. Sections allow paragraphs, lists, bold,
inline code and links; headings, raw HTML and images are refused.
Formula links every bare metric reference in AQL. Use instead links at least
one shared-word look-alike. Every link resolves to a project metric, with a
nearest-key suggestion on refusal. Keys are unique across datasets; a metric
cannot link itself. A look-alike suggestion prefers the same dataset.

The security follow-up on 2026-10-29 keeps cross-dataset mentions because
navigation is their purpose. The service redacts inaccessible links to
"another metric" before returning any description or summary. Public library
keys cannot authorize private project links. Search text and embeddings replace
only same-dataset links with labels. A built_from edge stays in one dataset.
CommonMark tokens distinguish links from code and refuse HTML, images and
unsafe link schemes. Renderers still treat the Markdown as untrusted.
Definition's "Also called ..." sentence supplies aliases, separated by commas
or "or" and ending in a full stop. Relation lists say when their limit cuts them.

Stops being right when links need a namespace beyond globally unique project
metric keys, or a concrete documentation need requires more Markdown.

On 28 December 2026, project format 7, `[words](/catalog/metrics/<dataset>/<metric>)`
replaced `[[metric_key]]`. Texts had two ways to link: terms, fields and pages used
Markdown links, and metrics brackets of our own that no editor, Git host or
assistant knows. One form for every target is one rule to learn and to check. The
rest of this section stands, with these changes. The api and the runner take a link
to a metric the reader may not see out of the text whole, words and address, and find
it by one spelling, so `mb check` and the catalog build refuse every other
(`metric_link_spelling`). They still read `[[metric_key]]`, for a catalog built
before the upgrade. Search text shows the words of a link within the same dataset
where it showed the metric's label. A link names its dataset, so a metric that moves
to another dataset breaks the links to it, and `mb check` suggests the new address. A
label rename leaves old words in the links, which the brackets did not. The design is
`docs/specs/2026-12-28-markdown-metric-links.md`. It stops being right if old words
mislead readers often; then let `mb fmt` bring them up to date.

## Terms

- A term is tagged on one dimension: the mart the Terms table of
  `docs/design/ecommerce_marts.md` names first. The same column on other
  marts gets a plain description that names where the term is defined.
- A categorical term's `Values` line lists every value the mart can hold.

## The checks

- **`anfra_validate`**: `anfra validate` on every semantic repo the changed
  files belong to, one `anfra query validate` per dataset to catch relationship
  loops, and `anfra query validate` for every query of every
  report, in the pinned image with no network. A report that names a field
  or metric that is not there fails here.
  On 2026-11-02, eight template datasets added 0.987 seconds in total,
  97 to 147 ms each, after a 2.248-second compiler validation on 0.14.2.
- **`semantic_rules`**, in Python over the AML text: the metric names
  (`docs/standards/naming.md`), labels as the key in words, the description
  shape, the `unit:` and `domain:` tags, a metric defined once, dimension
  names, term-tagged dimensions and term files, `_meta.yaml`, and the
  template's label on everything under a template. Term files and every
  `_meta.yaml` take their shape from `term.schema.json` and
  `apps_meta.schema.json` alone, which `load_project` also validates every
  one of them against; `semantic_rules` puts each schema error on its line
  and adds only what a schema cannot say: a term's file name and first
  sentence, a name clashing with a dimension, `related` entries that
  resolve, the template tag, and each report listed once, in the nearest
  `_meta.yaml`. With the template's
  redesign (`docs/design/ecommerce_template.md`) it adds the `tier:`,
  `direction:` and `rollup:` tags.
- **Tags**: `semantic_rules` refuses a tag that is not `key:value` in lower-case
  ASCII (`term` is the one tag without a value). Access by domain retired the
  sensitivity rule and its near-miss refusal: the domains check refuses any
  `sensitivity:` tag wherever it sits (`access.sensitivity_tag_retired`), and the
  api build and start refuse it too, since current policies ignore it.
  It refuses a dot in a dataset's `domain:` tag (`dataset_domain_nested`), since
  `<domain>_viewer` reads that tag exactly and would silently lose the dataset; a
  metric's `domain:` may nest.
- **Golden queries for the roles**: `semantic_rules` refuses a metric tagged
  `tier:north_star` or `tier:driver` that no golden query asks for in
  `measures { ... }` (`golden_query_missing`), and suggests the file of its
  dataset's queries, or `golden_queries/<dataset>.yml`. It reads files only. It
  covers the template's metrics in the core's template root and a project's own
  metrics, never the template's metrics installed in a project, which gets no
  golden queries. A hidden metric is left out. A golden file that does not read
  is refused with `golden_file_unreadable`, and the rule checks no metric until
  it reads, because an unread file cannot say which datasets it holds.
- **The template's own check** proves the metric tree's arithmetic edges and
  the golden queries on the dev build (`docs/design/ecommerce_template.md`).
- **"Shares a word of its label"**, which requires `Use instead` to name
  at least one of the other metrics with a link,
  compares a label's words in lowercase with a final `s` dropped, leaving out
  the naming words: total, number, of, average, median, percentile, share,
  rate, ratio, to, latest, opening, per, in, at, after, before, excl, incl,
  vat, a, an, the, and, or.

## AQL that holds, found while building the datasets

Proven against plain SQL on the dev build; each is how the template writes
it.

- **Ratios use `safe_divide(a, b)`.** A plain `/` has no zero guard, and on
  Postgres a zero divisor fails the whole query.
- **Share of a whole**: `percent_of_total(m, 'grand_total')`, a fraction from
  0 to 1 (the skill says 0 to 100); it keeps the query's filters and answers 1
  with no breakdown.
- **Breakdown denominators**: [`of_all(dimension)`](https://amql.org/docs/reference/aql/functions/lod/of_all)
  removes grouping and filters only on the excluded dimension. A date filter
  on another field stays. `keep_filters: true` preserves filters on that
  excluded dimension while removing its grouping. Our earlier claim that
  omitting it removed the period was wrong. It led to retaining reason
  filters in denominators, which could turn return and cancellation rates
  into 100%. Return and complaint denominators need no `of_all` across a
  one-way join. The page's `keep_filters` example says "across all time"
  without it, but the pin preserves other fields' filters: September 2026
  without `keep_filters` reads 0.0914, the same as the plain rate.
  Cancellation uses `of_all(cancellation_reason)` because
  numerator and denominator share the orders model.
- **A cohort baseline as a dimension**: the hidden dataset dimension
  `cohort_net_sales_in_month_zero_excl_vat_eur` filters cohort sales to month
  zero, then `dimensionalize(cohort_month_start_date)` attaches that baseline
  to every row of the same cohort. The retention metric can compare later
  months with it without filtering later months out of the query.
- **Latest month at any grain**: a customer month joins every day of its
  month through a hidden dates dimension (`calendar_month_start_date`) on an
  inactive relationship, and the measure is `count_distinct`, so "last 7
  days" or a quarter answers the month of the period's last day.
- **Latest and opening**: `| where(calendar_date == max(calendar_date))`, or
  `min` for opening, inside the measure; it follows whatever grain the query
  asks for. A latest count with no rows is null: wrap it in `coalesce(.., 0)`.
- **Average over days**: `unique(calendar_date) | select(x: m) | avg(x)`.
- **Sums of parts** (contribution margin) wrap each part in `coalesce(x,
  0)`: a day with ad spend and no sales has no sales row, and one null part
  makes the whole sum null.
- **Period comparison**: `m | relative_period(dim_ecommerce_high_level__dates.calendar_date, interval(-1 year))`.
  It shifts a filter on the field it names, whether the reader's date control
  or a `filters { ... }` line in the explore: with `calendar_date | month() ==
  @2026-09-01` the shifted column reads September 2025 (30,762.61 against
  24,984.96). **A filter on any other field is not shifted.** One on the fact's
  own date, `fct_orders_base__orders.order_created_date | month() ==
  @2026-09-01`, gave 24,984.96 in both columns, so the year earlier silently
  read as this year. A filter on `channel` applies to both columns unchanged.
  So filter on the dates dimension's `calendar_date`, never on a fact's date
  column, in a query that compares periods. Tried 2026-10-26 on the dev build
  with `dev_anfra.py anfra query`; rerun at an anfra bump.
  Beside `| week()`, shift by whole weeks, `interval(-364 day)`
  ([why](#a-week-compares-with-a-week-on-a-metrics-own-page-1-january-2027)).
- **Filters**: chain `| where(a) | where(b)` rather than `and`.
- **One-way joins are our default** for star and galaxy schemas, following
  [AMQL's filter direction guidance](https://amql.org/docs/aml/joins/filter-direction).
  Dimensions filter facts; a sparse fact must not narrow another fact's
  population through their shared dimension. Write the direction explicitly:
  `relationship(a > b, true, 'one_way')`. `rel_config(...)` fails validation.
- **Template relationship audit, 2026-11-02.** Returns to order lines,
  complaints to orders, and profit's costs and returns to orders are one-way
  so their fields leave sold-item and order denominators intact. All other
  relationships stay as follows:
  - Sales: lines to orders stays two-way so product selections count orders
    containing those products. Products to lines, dates to orders and refunds,
    and dates to targets stay one-way to protect shared populations.
  - Returns: orders to dates stays two-way within this single order population;
    lines to orders stays two-way for product-specific order counts. Profits
    to lines stays one-to-one, two-way, because both describe the same line.
    Products to lines stays one-way so a fact cannot narrow the product list.
  - Operations: orders to dates stays two-way within this order population.
  - Profit: profits to lines stays one-to-one, two-way at the same grain;
    lines to orders stays two-way for product-specific order counts. Orders,
    spend and targets to dates stay one-way to keep their populations apart.
  - Site: sessions, store visits, orders and lines to dates stay one-way;
    a channel of one fact must not restrict another fact's days.
  - Inventory: variant days to dates and variants, and lines to dates stay
    one-way to keep sales and stock independent. Lines to variants stays
    active and one-way: both shared dimensions filter facts without a reverse
    path around the graph. Activating it left all 517 answering audit queries
    unchanged; the old loop explanation was false. Profits to lines stays one-to-one, two-way at the same grain.
  - Marketing: spend, orders and targets to dates stay one-way. Campaign
    results to spend stays one-to-one, two-way at the same grain; lines to
    orders stays two-way for product-specific order counts. Dates to
    acquisition cohorts stays two-way to project monthly cohorts onto dates.
  - Customers: orders and lifetimes to dates, orders and customer months to
    customers, cohort months to acquisition cohorts, and targets to dates
    stay one-way to keep populations independent. Customer months to dates
    stays inactive and one-way for the latest-month count, whose measure
    activates the alternative month-grain relationship.
    Dates to acquisition cohorts stays two-way to project cohort months
    onto dates.
- **Two-way loops are refused.** A two-way loop (dates and channel) passes
  `validate` but all 14 audit queries fail with "Ambiguous paths detected".
  This does not forbid two shared one-way dimensions: inventory uses dates
  and variants with no reverse filter path.
- **Unreachable filters leave the metric whole on 0.14.2.** A child return or
  order-cost field cannot filter an order or line measure across a one-way
  join; complaint fields cannot filter delivery measures. August gross
  profit filtered to `size_too_small` reads 13,810.79, and on-time delivery
  filtered to a `late_delivery` complaint reads 0.9586. The service warns with
  `filter_not_applied` (Field warnings, below). Contribution composites exclude all six order-cost fields
  from cost parts and all 19 return fields from return parts with `of_all`.
  Any child-field breakdown repeats the total at the other selected
  dimensions. A cost-type filter repeats the unfiltered contribution total:
  these fields do not allocate contribution. Use Dates for a day's result.
  Model-level `of_all(fct_orders_base__order_costs)` validates on 0.14.2 but
  also removes the parent period on DuckDB and Postgres: August CM2 becomes
  -55,241.90 instead of 18,789.07 on the sample of 3 November 2026, before
  it was anchored to the calendar. List the fields
  explicitly instead; the golden tests discover every model field so an
  added field is exercised automatically.
- **Child copies of parent keys and dates are hidden.** Returns hide
  `order_id`, `order_line_id`, `product_id`, `variant_id`,
  `order_created_date` and `is_sold_item`; order costs hide `order_id`,
  `order_created_date` and `is_cancelled_order`; complaints hide `order_id`.
  Relationships and definitions still use them. Raw anfra `show` retains
  hidden fields with `hidden: true`; `engine.show` omits hidden dimensions
  and the catalog does not offer them. Hiding is presentation, not access
  control: hand-written AQL can still name them. On the sample as it was
  before it was anchored to the calendar, August `return_rate_items` by
  `fct_orders_base__returns.order_created_date` gave 0.00447 on 1 August,
  while the Dates field gave 0.136. Read the date from Dates and keys from
  the parent rather than building a rate on a child's copy.
- **Disconnected fields are refused as anfra decides.** Return and
  order-cost fields have no fact-to-fact relationship. All 114 audited pairs
  refuse. The answer is `400 unrelated_dimensions`, field `aql`, with a
  relationship rule, the suggestion to query them separately, and anfra's
  redacted message in `detail`. Retrying cannot add a join.
  anfra 0.24.0 answers "Relationship not found" as an unclassified
  `500 internal_server_error`. While `ANFRA_HIDE_ERROR_CAUSES=1` hid its
  message, the api retried it once and answered `502 engine_unavailable`.
  Since 2026-12-06 causes reach the api, redacted (`docs/decisions/anfra.md`),
  so the message match in `engine.ts` classifies it, and a classified refusal
  (`relationship_not_found`, or `compile_refused` for a 500 that names
  anfra's compiler) is never retried. The query is decided by Cerbos and
  audited before anfra is asked, and anfra's refusal is recorded on the same
  audit row. The api does not predict the refusal from definitions: which
  fields join is anfra's join logic, and a copy of it refused queries anfra
  answers.
  This stops being right when anfra answers the refusal as a classified query
  error with its own code.
- **Ignored breakdown warnings name each field and metric.** Gross profit by
  reason and channel repeats each channel's total and carries
  `breakdown_not_applied` for return reason. `repeated_total` additionally
  detects whole-column repeats. Do not add these repeated reason rows. Shorthand
  dataset metrics and model measures are recognized from dataset metadata
  after the result transaction finishes; the lookup shares the query's
  deadline and client cancellation.
- **`with_relationships` and order, fixed in 0.18.0.** Between the same two models, a metric's
  `with_relationships` takes effect only when the inactive relationship is
  listed before the active one; listed after, it is silently ignored and
  `validate` still passes. Proven on a scratch repo: (null, 3) against (2,
  1); in the marketing dataset, swapping the lines turned lifetime value to
  acquisition cost from 2.50 into 5.37.
  This persists on 0.14.2, despite the active-first order in the documented
  [role-playing pattern](https://amql.org/docs/aml/modeling-patterns/role-playing-dimensions).
  The 7 November 2026 upgrade to 0.18.0 gives the correct result in both
  declaration orders. Remove `relationship_order_unsupported` and its project
  guidance. The real anfra regression test checks both orders against data.
- **A breakdown with no path to a fact repeats that fact's total**, with no
  error: conversion rate split by the sessions' channel divided every order
  by each channel's sessions. The metric descriptions name known limits.
  `breakdown_not_applied` identifies gross profit by reason even when
  channels vary. `repeated_total` remains for measures and ad hoc expressions.
- `anfra validate` and `anfra query validate` print YAML on stdout; an
  unknown dataset prints `Error: ...` on stderr with no YAML. A report's
  first load takes about 10 seconds while anfra warms its sidecars.
- `anfra_validate` runs one `--network none` container with `anfra serve
  --addr 127.0.0.1:7878`, healthy in about 0.7 seconds, then one `docker
  exec anfra ...` per query at 0.05 to 0.2 seconds each. A report filter
  with no `field` is a manual filter and has no query to check.

## Access files

**A project's access files are read once, when a process starts, and are baked
into its image.** `stack/project/api.Dockerfile` copies `access/` into
`/project/access`, and `stack/project/cerbos.Dockerfile` copies
`access/policies/` into `/config/policies`, where `stack/cerbos/config.yaml`
reads them with `watchForChanges: false`. They stay in the image's read-only
root, with nothing mounted over them, so a recreated container serves its own
image's policies and starts again after the Docker daemon restarts. So a changed policy or service-account declaration
is a new image and a deploy. No running process reloads a file, and an edit on
the VM does not take effect.

The reason is rules 6 and 14: definitions change in Git, through a reviewed
pull request. A file that could change under a running process would let the
api disagree with the commit that `mb verify` compares (`GIT_SHA`).

Revoking a credential is not slowed by this. Credentials are rows in the app
database, revoked from the admin screen or `mb sa revoke` at once. A service
account removed from `service_accounts.yml` stops on the first request after
the deploy (spec, Sign-in and tokens).

The API reads service-account declarations at startup. People's assignments
use Postgres, administered through Access or `mb access` with transactional
audit, as approved in people_access.md. Cerbos's side is in place.

Stops being right when an organisation needs an access change in seconds and a
deploy takes minutes. The answer is then a reload endpoint behind an admin
credential that writes `audit_event`, not a watched folder.

## Trying it

`templates/ecommerce/semantic/scripts/dev_anfra.py` builds the template on
sample data (seed 42, scale 0.1, last day 2026-10-24), serves the marts as
the duckdb warehouse does, and runs any `anfra` command on the template's
semantic layer over them, or `anfra serve` at http://127.0.0.1:7878. On that
build, September 2026's net sales excl VAT through anfra is 24,984.96 EUR,
the figure the marts design reconciles.

## Store one run, then page or download it

Interactive website pages return complete results inline when they fit the page limits.
So does every service that reads its answer once and never hands out a
result id: metric values, goals, the Book, metric explanations, row-scope
checks, alerts, and the blocks of an MCP page read that print no CSV link.
A stored answer costs about 10 ms of Postgres writes and a deployment-wide
lock per query; an inline one costs nothing. Queries that need pagination or
a CSV download store the result in Postgres, and so does every page export.
MCP overlaps a small row insert with the next warehouse batch, with at most
one 64 KiB insert in flight per writer. The first unsorted page comes from
those same masked rows. A sorted first page uses the writer's transaction to
apply the same order and cursor as later pages. With available capacity, an authenticated MCP query
commits a small receipt and bearer credential, audits the query, and returns
the first page with `csv_status: pending`. PostgreSQL publishes the complete
result in the row writer's transaction. Other clients can use the URL
immediately. A download or page request waits up to four seconds, then returns
`result_pending` with a retry interval if the writer still runs. Retry the
same URL while the bearer is valid. An interrupted writer or a publication
that misses its 20-second deadline returns `result_publication_failed`.
Run the query again to get a new result in that case.

A signed-in reader's page read publishes the same way, so a stored answer no
longer sits on the read's critical path. Its writer sends each row insert
while the warehouse streams, holding at most 8 MiB of them unanswered (in
UTF-8 JSON; the heap can hold about twice that), and the answer goes out once
its rows are read, proved, decided, audited and masked. The receipt then
publishes the stored result in the background, under the same admission (one
pending per owner, four in the deployment), and only while two of the four
result connections are free when it finishes. Otherwise it publishes
synchronously, its inserts still sent while the warehouse streams. One page
read holds at most three result writers at once, its alert queries and a
writer still publishing included, so one page read always leaves the others a result connection; a
further stored answer waits for one of its slots. A page or CSV request waits for the
publication as an MCP reader's does: up to four seconds, or `result_pending`
at once while the waiter caps (four per owner, 32 per process) are full.

A browser reads every page of a table, pivot or map straight after the first,
so for a signed-in browser read the stored result was a detour on the way to
the screen. With `inline_complete`, an answer whose part needs no stored
result (a drawn pivot does) instead carries every row, past `page_size` too, with
a null `next_cursor`, when the rows come to at most 4 MiB of serialized JSON
(half of one principal's held-answer share) and the process has room: whole
answers being gathered share a quarter of the heap the sizing gives kept
answers, counted at 7.5 heap bytes per serialized byte and never less than
one whole answer, and the answer must
still fit the held-answer budget. Past either,
or when the budget is full, it arrives as its first page with a cursor, never
cut short. Its `result_id` then serves the CSV link alone. The rows are the
same masked rows the stored result holds, and the audit records the whole
answer. The SPA asks again for a page that answers `result_pending`, at most
five times. An anonymous reader and a page export still finish synchronously
and are paged. On the sample project a warm read of a large orders table
spent 800 to 900 ms of its 1.2 to 1.4 s writing the stored result before the
page saw its first row.

The receipt holds the writer's PostgreSQL transaction id. Other API replicas
can see whether publication committed or rolled back even after a restart.
While pending, the receipt has an expired timestamp so older API versions
cannot serve partial rows. The hourly expiry job retains failed receipts
for the bearer lifetime. Ready results keep their ordinary 24-hour expiry.
One owner can have one pending publication; the deployment admits four
up to a combined 512 MiB. Anonymous demo queries and queries that encounter a busy admission lock or pool finish through the existing
synchronous writer. Each API process admits four simultaneous waiters per
owner and 32 in total. Later pages and CSV downloads recheck ownership,
credentials and access before serving data and record the read in the audit log.
Paging never reruns anfra, whose rows have no stable order across executions.
The query row limit remains 1,000 by default and at most 50,000.
Stops being right when answers must outlive a warehouse publish as governed
snapshots; those need a separate lifecycle and explicit versioned definitions.

| Limit | Why it is this size | When it stops being right |
|---|---|---|
| 100 rows by default, 1,000 maximum per page | An agent can inspect a small page; people can ask for more without loading the whole answer. | Measured client workflows need another page size within the memory bound. |
| 2 MiB serialized per MCP page | The JSON-RPC id, absolute link and escaped text copy all count; halve wide pages until they fit. | The MCP format or client context budget changes. |
| 256 MiB per result | An arriving answer must leave room for auth and audit in the app database; overflow aborts and deletes it. | Real queries need larger exports and a separate storage design is justified. |
| 256 MiB of live results per principal | Old answers give way to the owner's newer work. | A measured workflow needs several large results at once. |
| 2 GiB of live results per deployment | One VM has finite database space; evict the owner's oldest results first, then other owners' oldest if needed. | Deployment size or concurrent principal count changes. |
| 24 hours | Enough time to inspect and download a run; reads expire immediately and the hourly job deletes rows and links. Backups have their own retention. | A reviewed retention rule requires shorter storage or durable snapshots. |
| 15 minutes per CSV link | A hosted MCP client can download without an API credential and retry a failed stream. | Client download times or the tolerated bearer exposure changes. |

Both byte caps are checked when a result publishes, under one advisory lock.
A result of at most 256 KiB, the size of nearly every page block, takes the
lock's shared mode and publishes beside the others. It does so while both
caps keep a margin of 256 KiB for every Postgres connection.
Neither cap is exceeded: of the shared results live at any moment, the one
whose check ran last saw every one committed before it, and the others held
a connection and the lock at that check, so they fit the margin. That needs
one result per transaction, the lock held to commit, the check after the
lock, no prepared transactions, and no other write to the caps without the
lock. A larger result, an anonymous one
or one inside the margin takes the exclusive mode, checks the caps exactly
and evicts as the table says. Under the exclusive lock alone, 13 small
results from one owner took three times as long as with no lock, and four
owners' bursts took five times as long.
Stops being right when results are usually larger than 256 KiB, or
`max_connections` grows so far that the margin swallows a cap.

`csv_url` is a relative deployment path on REST and an absolute URL on MCP,
built from the configured resource origin. Browser sessions download stored
results through the authenticated result route until the result expires.
MCP and API-token query and page answers mint a fresh bearer link bound to
the result, principal and minting credential. Postgres stores its SHA-256 digest. Anyone receiving it can download every row until
expiry while the owner's access and credential hold. Keep links out of logs
and transcripts. MCP answers carry `Cache-Control: no-store`; audit strings
containing `mb_dl_` are digested by the shared audit writer. Revisit absolute
URLs if a deployment gains several public origins with explicit trust rules.

CSV is streamed as UTF-8 with RFC 4180 quoting, headers, unrounded decimal
strings and empty nulls. Formula-like string cells receive an apostrophe.
That protection differs from the spec's exact-value wording. A first MCP page
that cannot fit even one row refuses and deletes its newly stored result;
an existing result survives a refused page read and remains downloadable.
These differences need an explicit spec decision, not a claim of CSV recovery.

A REST store page reads at most 2 MiB from the store, serialized: every
byte Postgres sends for the page, its metadata and cursor reads included.
A page always returns one row, so a read can reach its metadata plus one
stored row.
CSV chunks cap at 4 MiB and a stored row at 2 MiB. CSV admits one stream per principal and two per deployment with
backpressure. A four-connection result pool separates these reads and writes
from auth and audit. Revisit these bounds when measured row widths, concurrent
use or the database's memory change.

The held-answer budget now guards pages: a 16 MiB main pool charges twice
each final Buffer, at most 8 MiB per principal. Charges up to 64 KiB use a
2 MiB pool capped at 256 KiB per principal, falling back within the main share.
Temporary contention returns `answer_budget_full`; a page over its share
returns `answer_over_share`. Two principals can fill the main pool; eight can
fill the small pool. Remeasure after changes to Node, anfra, serialization,
baseline memory or the 512 MiB api container limit.

The 50,000-row probe uses a 1,000-character payload, four concurrent queries
per transport, and a streamed CSV read of 51,750,104 bytes through REST
credentials and the MCP link. On 2 November 2026, cumulative cgroup peaks
were 250,572,800 bytes after REST pages, 269,578,240 after REST CSV,
270,581,760 after MCP pages and 270,581,760 after MCP CSV (258.05 MiB
overall), with zero OOM kills and zero held page bytes after completion.
These include the probe's streaming client in the same 512 MiB container.
Run the `pages` workload in `apps/api/test/query-memory-probe.mjs` to repeat.


## SQL passthrough while a tag is masked, 2026-11-28

anfra's SQL passthrough functions (`sql_*`, `agg_*` and `ai_*`) paste a
native function call into the compiled SQL. Through them a caller reached
DuckDB functions that read a masked column no reference names. While any
policy tag is masked for the caller, the query service refuses caller AQL or
query input that names one, with `masked_field_passthrough`, before anfra
compiles. The compiled-SQL checker stays as the second wall and accepts only
the functions anfra emits for typed AQL. Dimension, measure and metric
definitions in git are reviewed and may still call passthrough; reports and
pages in git run through the same check and are refused for a caller with a
masked tag. The checker's whole-row and star refusals must stay, because
`private__table_to_json` is callable. Spec: "AQL's raw-SQL escape" in
`docs/specs/2026-11-28-column-policy-tags-and-masking.md`.

Stops being right when anfra's compiler applies column rules from `dataperm`
attributes. Its `dataperm` package names caller attributes for row and column
rules, but nothing in the compiler reads them in 0.22 to 0.24 (upstream task
T3). Masking should then move into anfra, and the API's two walls become a
check on what anfra compiled.

## Functions a fixed calendar allows, 2026-12-12

A served semantic source qualifies for calendar replay
(`calendar_replay_version`) only if no definition can read the clock. The
api then replays an answer through its UTC day and keeps compiled SQL across
days without a compile. One unknown call anywhere turns this off for the
whole project, and every page read then pays a compile for each query.
`apps/cli/src/metrics_book/semantic_source.py` lists the functions allowed.

**Decision.** `cast`, `date_trunc`, `extract`, `greatest`, `least`, `nullif`
and `round` join the list.
- `cast` is the one real definitions need: 101 uses in 40 files of anfra's
  public example projects, and a larger real project's
  `cast({{ #SOURCE.x }} - 1 as date)`.
- The other six unlock no project there today. They read no clock, so they
  cost nothing to allow.

**Why it is safe.** A cast reads the clock only through a string. Postgres
reads 'now', 'today', 'tomorrow' and 'yesterday' in a date or time string
next to any character but a letter: '_now', 'today_' and 'today10:00'.
DuckDB 1.5 reads none of them. The check refuses those words anywhere in SQL
or AQL and in any AML string but a name, type, format, label or description.
It also refuses two strings a line break joins, a Unicode escape, and an
interpolated AML value.
A string built at run time with `||` keeps its SQL, and the api's replay
plan check refuses to keep its answer.
`apps/cli/tests/semantic_source_clock_security_test.py` runs every spelling
through each function on both warehouses.

**It stops being right when:**
- a warehouse reads the clock from text in a way the test's spellings miss;
- anfra folds a cast of a string into a date when it compiles;
- one of these functions gains a clock-reading form.

The security test then fails, or needs a new spelling.

## Field warnings, 2026-11-03

The query service tells a caller when a filter or breakdown field does not do
what it reads as doing. The numbers do not change. REST, MCP and CLI receive the
same warnings from this one service.

Each field is decided from definitions alone, without a compile. The query's other
filters matter only to a metric that lists rows, below.
`filterReaches` reads the metric's definition from anfra's show answer, which the
service already holds, and finds the models it aggregates, following nested
metrics and measures. It then walks the catalog's active relationships from the
field's model: a filter flows from the one side to the many side, and back only
across a two-way relationship. The field reaches the metric when it reaches one
of those models. `of_all` and `exclude_grains` remove the fields they name
unless they keep filters; `with_relationships` switches the joins it names, on
or off. A `where` condition on fields of one model adds no model. A call or a
metric in a condition, such as `max(dates.day)`, reads rows of its own, and so
does a bare model, as in `orders | group(dates.day) | select(...)`. A filter that
reaches only such rows, on the metric's joins or on the dataset's, is left
undecided.

A metric that lists rows by fields of several models never says "no effect".
anfra 0.30.0 joins those models through whatever model connects them, so a
filter on that one counts too. The models are counted over the whole metric:
those one condition compares, as in `where(dates.month == 'a' and orders.channel
== 'b')`, those a `group` or `unique` names, those beside an aggregate in a
condition, and those any function names that the rule does not know, such as a
window function. So a function anfra adds later is a list until the rule learns
it. Plain conditions side by side, `where(a, b)`, are none. A list over one
model counts as well where a condition on another comes to it back across a
join, from many rows to one: in `daily | where(countries.code == 'DK')`, with a
two-way join from targets to dates, anfra lists the days from any rows that
connect dates and countries. The query's other filters and the dataset's row
rules count as such conditions. A month filter leads back to no list over a
many-to-one join, so stock metrics still say which other filter misses them. A
breakdown on a model outside the list belongs to it: anfra lists the pairs of a
month and a country together, so beside one such a metric never says "no
effect". A page never says that a filter misses such a metric, since its blocks
split figures in many ways; it still names a filter that only picks days. For a
metric that lists nothing, a filter can still pick which rows of the breakdown
are shown; each number stays the same, so "no effect" holds. Not so for a rank,
a running total or a share: a function the rule does not know may work a number
out from the answer's other rows. Beside any breakdown, and on a page, such a
metric says nothing of a filter. It still says when the one breakdown itself
does not split it. A one-to-one join carries a filter both ways, whatever
direction is written.

The rule never sees the query's literal, so it needs no special case for another
value or an `or`. It executes no SQL, compares no numbers and reads no
warehouse.

The rule answers what anfra's compile answers: a filter reaches a metric when
`field == null` and `field != null` compile to different SQL. All 11,255
ecommerce template candidates match decisions recorded from anfra 0.26.0's
compiles (`query-warning-decisions-{1,2}.test.ts`). `query-filter-reach.test.ts`
compiles one case per construct on the pinned anfra, and the pinned halves fail
with how to re-record when the pin in `stack/compose.yml` moves. A definition
using something the rule does not model (`of_all_except`, `keep_grains`,
`dimensionalize`, `by`, `exclude`, `keep`, `previous`, `time_spine`, a period or
running-total function, `of_all` or `exclude_grains` of a whole model, which on
anfra 0.24.0 also drops filters on other models' fields, a pipe it cannot parse,
a join switched in a form below that it does not know, a circular reference,
statements or an `explore` block, a field written with `::`, a function written
with `!`, `where` without a metric, or a text, date or comment that anfra may
end elsewhere, as one with a backslash or a `$`), a field that could reach the
metric only through a join the catalog leaves out, and a field that is no
dimension of the dataset settle as `warnings_not_checked`. No template metric
does.

One check covers all metrics and filters of a query or a page. It reads each
definition once and counts its steps, and past a fixed limit (`FILTERS_WORK`)
every pair left settles as `warnings_not_checked` too. The limit holds the api
for about a tenth of a second, and 64 metrics under 300 filters stay below half
of it.

How a metric switches its joins, each read as anfra 0.30.0 compiles it
(`query-filter-reach-joins.test.ts`):

- `a.x > b.y`, a join's name in quotes, or `relationship(...)` around either with
  `true` or `false` and, if written, `'one_way'` or `'two_way'`. Without a
  direction the dataset's own holds. After outer switches that gave it another
  one and turned the join off, it is undecided.
- Of two `with_relationships`, one inside the other or one after the other in a
  pipe, the inner or earlier one wins.
- A pipe applies to the arguments of the pipes before it, `select` included, and
  to all of a sum or a ratio before it. After a comparison, `and` or `or` anfra
  applies it to the right side alone. So a switch or an exclusion is read only
  after terms joined by `+ - * /`; after anything else the metric is undecided.
- One call that names a join twice, a join written the other way round or with
  the other sign, one the dataset does not have, and a switch handed to another
  function, as in `eval(orders.amount, with_relationships('order_day'))`, leave
  the metric undecided.

The catalog leaves out a `many_to_many` join and an inline join written with
`<`, `=`, `==`, `>=`, `<=` or `!=` (anfra 0.24.0 reads each as one_to_one, and
the reader does not assume what its condition compiles to). The dataset node
names their models as `uncatalogued_joins`, and each of them with its name, its
models from and to and whether it is on as `uncatalogued_join_states`. One that
is off for the metric carries nothing. One that is on is taken both ways, which
is more than anfra carries: a field that does not reach the metric even so has no
effect on it, and one that reaches it only so is undecided. A catalog without the
states, written by an older runner, counts each join as on.

anfra 0.30.0 works the days a filter selects out once per query. Where a dataset
has such a join and the metrics of one query are read under more than one set of
joins, directions or excluded fields, a metric can read days a filter chose for the one beside it (`mayShareDays`). So
`filter_not_applied` is not said there of a filter that reaches another metric
of the query; the answer carries `warnings_not_checked`. A page's note on the
figures a filter misses follows the same rule over all the page's metrics of a
dataset. `breakdown_not_applied`
is still said, since it also rests on the values the answer holds. This stops
being right when anfra keeps the days of two such metrics apart.

The catalog job always writes
`uncatalogued_joins`, `[]` for none, so a catalog without it, written by an
older runner, is read as unread: every warning stays `warnings_not_checked`
until the catalog job rewrites it, and the read is not cached. A cached read
holds only for the passed `catalog_sync` it was taken under; each later check
reads that one row and reads the relationships again when a newer sync passed.

Stops being right when anfra applies filters in a way show does not describe;
the construct test then fails on a new pin. Compiling every pair instead was
refused as waste: two compiles per metric and field, 21,936 for the
template, to decide what the definitions already say.

A checked filter gets one of two warnings, or none:

| Code | Case | Extra field | Example, August 2026 gross profit |
| --- | --- | --- | --- |
| `filter_not_applied` | The field does not reach the metric. | | `return_reason == 'size_too_small'` reads the whole 13,810.7864. |
| `filter_applied_through_relationship` | The field reaches, but only across a fan-out. | `relationship`, as AML writes it | `calendar_date == @2026-08-15` on `cohort_retention_rate` reads the whole month's 0.61. |

The engine turns a cross-model `or` into a semi-join on the other field,
using the rows that hold `return_reason`. It keeps the key values found on
those rows matching either side. On August 2026 sample data, `size_too_small OR
web` reads 13,810.7864; `no_such_reason OR web` reads 6,549.2300. A key with no
return row disappears even when the other side names it: `no_such_reason OR
calendar_date == @2026-08-01` returns 0.0000, whereas the date alone returns
642.3911. Ten of August's 31 days have this trap.

Cross-model `and` also uses a semi-join: `web and reason == 'no_such_reason'`
reads 0.0000, while `web and reason == 'size_too_small'` reads 6,549.2300.
Separate comma clauses read 6,549.2300 for either reason. The API reports
`warnings_not_checked` for either multi-field `and` or `or`; a per-field
decision cannot establish a field's effect inside that combined clause.

**`filter_applied_through_relationship`.** The SQL differs here, so the first rule
is silent. The service walks the active AML relationships, which the catalog job
writes to `catalog_node`, from the field's model to the models the metric reads. A
filter flows from the one side of a relationship to the many side, where each row
has one value: that is a direct filter and it does not warn. Across a two-way
relationship from the many side to the one side, it can only keep the keys that
have a match. Dates to cohorts is that step: a date selects its whole first-order
month, which is why 15 August, 20 August and the whole month read the same. The
warning names the relationship at the first such step. It stays silent when any
model the metric reads has a direct path, because part of the metric then filters
by row. If coarse paths name different first relationships, the service cannot
name one effective key and makes no shared-key claim. A metric definition that
overrides relationships carries `warnings_not_checked`
for that path check: active relationships cannot describe its chosen path. An
empty catalog read carries `warnings_not_checked` and is retried on the next
query; no relationship claim is made until the catalog supplies it.

A one-field breakdown carries `breakdown_not_applied` when the field does not
reach the metric and its non-null value never changes across the answer. The
existing first row and `differs` flags cover every batch, including queries with
several measures. No grouped metric cells or keys are retained.

Breakdowns with two or more fields carry `warnings_not_checked`, including
`calendar_date | month(), return_reason`. Numbers do not change. Zero of the 113
template goldens use two breakdowns, and the exhaustive matrix breaks down by one
field only. Bring this check back when a measured multi-field use case justifies
it, with a bounded summary inside the answer budget and regressions for combined
measures, transformed dimensions and wide rows.

### What is not checked

The filter scan proves that a clause is supported before checking it. Commas at
the top of a `filters` frame split clauses on masked text; commas inside brackets
do not. A clause must name exactly one distinct field in any shape. A clause
naming two or more distinct fields makes the query `warnings_not_checked`, with
no `filter_not_applied`. Comma-separated clauses and same-field `and` remain
checked. A dot outside a word or a word that could be an unclassified field also
makes the query not checked. Functions and named arguments are identified by their
opening parenthesis or colon. The scan is one pass and does not recurse.
`like`, `ilike`, `not like`, and `matches` with a literal month or date range are
checked. Relative date words in `matches @(last 7 days)` and `interval(7 days)`
remain not checked because those words cannot be classified safely.

For example, `channel != 'store' and (reason == 'size_too_small' or channel ==
'web')` is not checked. Neither is a spaced reference such as `orders . channel`,
including a newline or comment before the dot. Comparisons between bracketed
expressions and multi-field calls are not checked either. In August gross profit,
changing `no_such_reason` to `size_too_small` moves these answers:

| Filter shape | First | Second |
| --- | ---: | ---: |
| `(web or store) == (reason == value)` | 4,602.0404 | 13,810.7864 |
| `(web and not store) != (reason == value)` | 6,549.2300 | 13,810.7864 |
| `concat(orders . sales_channel, reason)` | 0.0000 | 6,549.2300 |
| `case(when: orders . sales_channel == 'web', then: reason == value, else: false)` | 0.0000 | 6,549.2300 |

A quote the scanner cannot close safely also carries this terminal warning.

Only dataset metrics requested by name are checked, including a direct alias. A
query that names anything else in `measures` carries one `warnings_not_checked`
alongside the warnings for its named metrics: `x: total_gross_profit_excl_vat * 1`
filtered by `return_reason` reads 13,810.7864 and carries it. The rule does
not read an expression the query writes, only governed definitions. `repeated_total` still catches an expression that repeats under a varying
dimension, and only that.

A query using `with_relationships`, explore-level `relationships`, `of_all`, `of_all_except`, `select` or `where` carries only
`warnings_not_checked`. The rule reads the governed definition, so it does not
describe a query's own overrides. Structured filters with `aggregation` and AQL with more than one `explore`
are also not checked. An expression aliased to a governed metric name is still
an expression and gets no governed-metric claim. Breakdown checks also stay
undecided for dataset-defined dimensions within a metric, including
`dimensionalize`, and for relationships overridden by the metric. The catalog
labels dataset-defined dimensions with `defined_in_dataset`; the API never
inspects their SQL. Missing dependency metadata also leaves grouping unchecked. These cases can
change grouping without changing whether a field reaches the metric. Repeating will not help
in any of these cases, and the suggestion says so. `warnings_not_checked` means
silence is not evidence that every field applied.

### Timing and bounds

The warning plan scans text iteratively in linear time, without recursive
descent or rescanning nested brackets. It stays before the data query; anfra
still decides whether the AQL is valid. Above `WARNING_PLAN_MAX_CHARS`, 64 KiB
across AQL and filter expressions, the service skips planning and returns
`warnings_not_checked`: the query is too long to check and repeating will not
help. This limit changes neither query acceptance nor the answer.

Warning decisions make no anfra call and run nothing in the background. They
wait only for the dataset's relationships, one Postgres read per dataset and
process, at most 300 ms, independently of the data-query deadline. A read
still pending then gives the answer one `warnings_incomplete` asking the caller
to repeat the query; an empty read is retried on the next query.
Query-defined dimensions cannot shadow catalog fields: anfra refuses those
definitions before any warning decision.

### Copies of parent fields

Twenty-one additional copies are hidden from offered breakdowns and `engine.show`.
The parent audit compares values and members for each dataset metric alone.
Hiding changes discovery only; existing hand-written AQL still works.
The copied order-lines `order_created_timestamp` is hidden along with its copied
date. A fact's own event or observation dates remain visible, including variant
days' `calendar_date` and customer months' `month_start_date`.

The orders fact keeps its own `customer_id`. Four comparisons differ only in
member count, 211 orders-side members against 2,719 customer-side members, with
one repeated metric value on both sides. This direct customer key is not a header
key copied onto a child fact. Hiding it would remove `customer_id` entirely from
Marketing, Operations, Sales and Site.

These seven matching fields also remain visible: campaign results' `ad_spend_sk`;
order line profits' `order_line_id`, `order_id`, `customer_id`, `is_cancelled_order`
and `is_sold_item`; and cohort months' `cohort_month_start_date`. They describe the
same event or cohort as the parent, including attributes of the event rather than
only columns that define its grain.

Order lines' `sales_channel`, `customer_type` and `shipping_country_code` remain
visible. Each differs from the parent's field on `store_conversion_rate` and
`average_net_sales_per_session_excl_vat` in Site. Their fact populations differ:
line-side attributes describe sold lines, while the parent includes orders that
have no matching line in that query. The copy rule covers parent keys and dates,
not every descriptive attribute.

The hides deliberately leave no offered `variant_id` in Marketing, Profit,
Returns, Sales or Site, and no offered `product_id` in Marketing, Profit or Site.
Hiding `customer_first_order_date` also removes the only real split for eight
metric/field pairs, including `median_days_to_second_order`. These costs prevent
misleading choices in discovery; they do not remove the AML fields.

### The sample-data oracle

The default sweep chooses pairs by SHA-256 rank, covering every dataset metric
and every distinct model field on both warehouses without their Cartesian product.
A field reused by several datasets is sampled in one of those contexts; the full
sweep checks them all. Each sampled field is used as a filter or breakdown, also
chosen by hash; the full sweep checks both. A sample reuses a returned breakdown
member and reads a complement only when an unchanged answer needs explaining.
Parent-copy samples choose one metric and dataset per physical copy by the same
stable hash rule.
The default also selects one golden query per dataset by stable hash; full mode
retains all 113 golden queries.
Dedicated shapes cover every warning code. Set `MB_WARNING_SWEEP=full` to run
the exhaustive filter, breakdown and parent-copy comparisons. The full sweep
is required when warning code, a template's semantic files or the anfra pin files
change. The default fails only `test_warning_oracle` for such a diff from the
merge-base with `main`, naming `MB_WARNING_SWEEP=full`; other tests still collect
and run, including security tests. `MB_WARNING_SWEEP` accepts only unset or exactly
`full`; an invalid value refuses collection. Sample artifacts use a `sample-` prefix and do not replace the exhaustive lists below.

The oracle uses seed 42, scale 0.1 and end date 2026-10-24, selecting August 2026.
The full sweep tries every metric and every offered field, including the newly hidden
copies, as both a filter and a breakdown on DuckDB and Postgres. Compatible
metrics are batched; a refused batch is asked again one metric at a time, so
k refused metrics cost k + 1 refusals rather than up to 2n - 1 by halving.
A model's fields refuse the same metrics, because anfra refuses a breakdown
when the field's model has no relationship to a model the metric aggregates
twice. Each refusal is one compile anfra refuses and the api does not retry;
the grouping also saves running answered metrics alone. So the first
breakdown of a model's field learns them, and its other fields ask the rest
as one scope and each of those metrics alone: every refusal is still observed,
and no request only repeats one. A scope that holds a metric the field refused
alone is not asked again. A breakdown's first member is the filter's value;
only a field without an answered breakdown asks for a member alone.
A complement filter is asked only for a scope with a silent unchanged answer
to explain, and only when the breakdown in that scope has not already shown
the field moving the metric. A model's first breakdown starts from the metrics
the dataset's other models refused. Each answer is compared with a baseline containing the same metric set.
Metrics asked together can change anfra's join context. Customers' new
customers by a customer lifetime field repeat 73, their total, alone, but
null beside the lifetime metrics, so plan variance repeats -1. A warned
answer that repeats one value other than the scope's total is explained
(`scope_context`) only when the metric asked alone repeats its own total and
carries the same warning.
The sorted warned `[dataset, metric, field, kind]` rows must have the same pinned
SHA-256 on each warehouse. The next full run must list every moved row before
updating that pin; equal totals cannot hide a warning moving to another pair.
On DuckDB each oracle is cut by dataset across stacks that run side by side
(`ORACLE_DATASETS` in `stack/e2e/e2e_selection.py`): the warning oracle in
five parts, the parent copies in two, each part planned under 20 minutes with its
stack and chain. The parts' datasets together are every dataset with a
metric, and the warned pairs' pin is checked on all parts' rows together by
the part that finishes last.
Parent-copy comparisons request one metric at a time, because adding another
metric can change join context. Every returned page is inspected. Numbers agree within 0.000001.
Timestamp filters use the first member's month; other filters use its value.

The pinned engine refuses 581 breakdown pairs: 64 in Customers and 517 in
Inventory. anfra refuses each with "Relationship not found", which the api
answers as `400 unrelated_dimensions` with anfra's message in `detail`.
These have no answer to compare. The parent-copy comparison meets 115 of
them, each copy query alone: 5 in Customers and 110 in Inventory.
The query service leaves those existing refusals in place. The fixture records
each request and pins these counts. The variant-day key breakdown reaches the
API's 50,000-row limit; every returned row is compared, and `has_more` remains
explicit. The fixture records the capped requests too. These limits must be
checked again at an anfra bump.

Silent unchanged pairs are checked against an actual complementary filter and
against every returned breakdown member in the same metric scope.
`counterfactual_moved` records a changed number in at least one of those checks.
`zero_or_null` requires the tested populations and all returned groups to stay
zero or null. `one_member` requires removing that member to empty the value.
Removing a component's only member can leave other composite parts; a nonzero
residual must differ from the baseline and is `counterfactual_moved`.
For example, expected contribution profit by `has_cost_recorded` has one true
group at 7,220.1866. Excluding true changes it to -4,981.0400 on both warehouses;
excluding false retains the baseline. Other composite parts supply that residual.
`complete_coverage` is restricted to the measured cost-coverage rate that reads
1 across all tested populations and groups. `equal_shares` is restricted to the
share of returns exchanged by VAT rate: in the 0.1 sample a quarter of August's
accepted returns are exchanged at each rate that has any, 7 of 28 and 2 of 8.
The marts must show groups of different sizes with the total's share, and the
breakdown must hold exactly those rates. `cohort_month_grain` pins retention
at 0.61 for every August day: dates reach the cohort through
`calendar_month_start_date`, so they select first-order months rather than daily
cohorts, and the filter carries `filter_applied_through_relationship`. Selecting a
date outside August returns null. The one finished-month
member is removed using that actual member, rather than another fact's first
member. Both checks assert the resulting value changes or empties.
`unchecked_scope` requires a dataset-defined dimension or a declared
`dimensionalize` or `with_relationships` dependency and an explicit `warnings_not_checked` in the actual answer. `refused_grouping` names a pinned
engine refusal. No tag alone excuses a constant value. Any other silent unchanged
pair fails the oracle, as does a `filter_not_applied` with a changed answer.
Shared-key warnings are counted separately: their named relationship must be an
active two-way AML relationship, and their numbers may change. The
shapes oracle pins the four `or` values above with their warnings on both warehouses.

The null rule removes 13 warnings from the previous literal/clause rule on each
warehouse. Each removed warning names a field whose complementary filter changes
the answer, such as `is_cancelled_order`; the original tested value alone kept
the baseline. No new does-not-reach warning is added. The relationship walk adds
451 shared-key warnings per warehouse: 48 keep the tested number and 403 change
it. Both warehouses agree on every warning decision. All 2,374 silent unchanged
pairs per warehouse have an asserted explanation in the generated list below.
These counts and the list were measured on the sample before it was anchored to
the calendar. The list has no row for `equal_shares`, which the anchored sample
needs for `share_of_returns_exchanged` by `fct_orders_base__order_lines.vat_rate`.

<!-- filter-oracle:begin -->

The completed anfra 0.18.0 sweeps add exactly 14 warned breakdown pairs for
`number_of_returning_customers`. Their empty counts now return zero rather
than null. The previous warning identities and all 2,374 silent unchanged
pairs, including their explanations, match on both warehouses. The exact
addition and warning hashes are recorded in
[the upgrade decision](anfra.md#warning-identity-after-the-count-change).

The generated lists below name every silent unchanged pair. Brace notation
`Model.{a, b}` lists `Model.a` and `Model.b`. It is a set, not AQL.

| Warehouse | Metric/field checks | Numeric answers | Warned pairs | Silent unchanged | Refused |
| --- | ---: | ---: | ---: | ---: | ---: |
| `duckdb` | 21,258 | 20,678 | 7,789 | 2,374 | 580 |
| `postgres` | 21,258 | 20,678 | 7,789 | 2,374 | 580 |

| Dataset | Metrics | Use | Explanation | Warehouses | Fields |
| --- | --- | --- | --- | --- | --- |
| `ecommerce_customers` | `cohort_retention_rate` | breakdown | `cohort_month_grain` | both | `dim_ecommerce_high_level__dates.calendar_date` |
| `ecommerce_customers` | `number_of_active_customers` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}` |
| `ecommerce_customers` | `cohort_net_sales_retention_rate`, `cohort_retention_rate` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__cohort_months.{cohort_month_start_date, number_of_cohort_customers}` |
| `ecommerce_customers` | `median_days_to_second_order` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__customer_lifetimes.{has_finished_365_days, has_finished_90_days, lifecycle_stage}` |
| `ecommerce_customers` | `average_number_of_orders_per_customer`, `number_of_new_customers`, `number_of_ordering_customers`, `number_of_returning_customers`, `returning_customer_rate`, `share_of_orders_with_identified_customer` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_customers` | `plan_variance_of_number_of_new_customers` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.{metric_name, series}` |
| `ecommerce_customers` | `plan_number_of_new_customers` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_planning_base__daily_targets.{metric_name, series}` |
| `ecommerce_customers` | `cohort_net_sales_retention_rate`, `cohort_retention_rate` | breakdown | `one_member` | both | `fct_ecommerce_high_level__cohort_months.has_finished_month` |
| `ecommerce_customers` | `cohort_net_sales_retention_rate` | breakdown | `unchecked_scope` | both | `dim_customers_base__customers.{customer_country_code, has_marketing_consent}`; `dim_ecommerce_high_level__dates.calendar_date`; `fct_orders_base__customer_months.{customer_first_order_date, customer_id, customer_month_sk, has_order_in_month, is_active_customer, month_start_date, months_since_first_order}`; `fct_orders_base__orders.{cancellation_reason, channel, customer_first_order_date, customer_id, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_cancelled_timestamp, order_created_date, order_created_timestamp, order_id, order_number, order_total_incl_vat_eur, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours, transaction_fee_excl_vat_eur}`; `fct_planning_base__daily_targets.{daily_target_sk, metric_name, series, target_date, target_value}` |
| `ecommerce_customers` | `number_of_active_customers` | breakdown | `unchecked_scope` | both | `dim_ecommerce_high_level__dates.calendar_date`; `fct_orders_base__customer_months.{is_active_customer, month_start_date}` |
| `ecommerce_customers` | `repeat_purchase_rate_within_365_days`, `repeat_purchase_rate_within_90_days` | breakdown | `zero_or_null` | both | `dim_customers_base__customers.{customer_country_code, customer_created_date, customer_created_timestamp, customer_id, has_marketing_consent}`; `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__cohort_months.{cohort_month_sk, cohort_month_start_date, cumulative_gross_profit_per_customer_excl_vat_eur, has_finished_month, months_since_first_order, net_sales_excl_vat_eur, number_of_cohort_customers, number_of_ordering_customers}`; `fct_ecommerce_high_level__customer_lifetimes.{acquisition_channel, customer_first_order_date, customer_id, days_to_second_order, first_order_main_product_category, gross_profit_within_365_days_excl_vat_eur, has_finished_365_days, has_finished_90_days, lifecycle_stage, net_sales_within_365_days_excl_vat_eur, net_sales_within_90_days_excl_vat_eur, number_of_orders_within_365_days, number_of_orders_within_90_days, rfm_segment}`; `fct_orders_base__customer_months.{customer_first_order_date, customer_id, customer_month_sk, has_order_in_month, is_active_customer, month_start_date, months_since_first_order}`; `fct_orders_base__orders.{cancellation_reason, channel, customer_first_order_date, customer_id, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_cancelled_timestamp, order_created_date, order_created_timestamp, order_id, order_number, order_total_incl_vat_eur, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours, transaction_fee_excl_vat_eur}`; `fct_planning_base__daily_targets.{daily_target_sk, metric_name, series, target_date, target_value}` |
| `ecommerce_customers` | `average_365_day_net_sales_per_new_customer_excl_vat`, `average_90_day_net_sales_per_new_customer_excl_vat` | breakdown | `zero_or_null` | both | `dim_customers_base__customers.{customer_country_code, customer_created_date, customer_created_timestamp, customer_id, has_marketing_consent}`; `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__cohort_months.{cohort_month_sk, cohort_month_start_date, cumulative_gross_profit_per_customer_excl_vat_eur, has_finished_month, months_since_first_order, net_sales_excl_vat_eur, number_of_cohort_customers, number_of_ordering_customers}`; `fct_orders_base__customer_months.{customer_first_order_date, customer_id, customer_month_sk, has_order_in_month, is_active_customer, month_start_date, months_since_first_order}`; `fct_orders_base__orders.{cancellation_reason, channel, customer_first_order_date, customer_id, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_cancelled_timestamp, order_created_date, order_created_timestamp, order_id, order_number, order_total_incl_vat_eur, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours, transaction_fee_excl_vat_eur}`; `fct_planning_base__daily_targets.{daily_target_sk, metric_name, series, target_date, target_value}` |
| `ecommerce_customers` | `average_365_day_gross_profit_per_new_customer_excl_vat` | breakdown | `zero_or_null` | both | `dim_customers_base__customers.{customer_country_code, customer_created_date, customer_created_timestamp, customer_id, has_marketing_consent}`; `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__customer_months.{customer_first_order_date, customer_id, customer_month_sk, has_order_in_month, is_active_customer, month_start_date, months_since_first_order}` |
| `ecommerce_customers` | `number_of_active_customers` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}` |
| `ecommerce_customers` | `cohort_net_sales_retention_rate`, `cohort_retention_rate` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__cohort_months.{cohort_month_start_date, number_of_cohort_customers}` |
| `ecommerce_customers` | `median_days_to_second_order` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__customer_lifetimes.{has_finished_365_days, has_finished_90_days, lifecycle_stage}` |
| `ecommerce_customers` | `number_of_new_customers` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_customers` | `plan_variance_of_number_of_new_customers` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.{metric_name, series}` |
| `ecommerce_customers` | `number_of_returning_customers` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{fulfillment_status, is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_customers` | `average_number_of_orders_per_customer`, `number_of_ordering_customers`, `returning_customer_rate`, `share_of_orders_with_identified_customer` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_customers` | `plan_number_of_new_customers` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_planning_base__daily_targets.{metric_name, series}` |
| `ecommerce_customers` | `number_of_active_customers` | filter | `unchecked_scope` | both | `dim_ecommerce_high_level__dates.calendar_date` |
| `ecommerce_customers` | `average_365_day_gross_profit_per_new_customer_excl_vat`, `average_365_day_net_sales_per_new_customer_excl_vat`, `average_90_day_net_sales_per_new_customer_excl_vat`, `repeat_purchase_rate_within_365_days`, `repeat_purchase_rate_within_90_days` | filter | `zero_or_null` | both | `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__customer_lifetimes.{acquisition_channel, customer_first_order_date, customer_id, days_to_second_order, first_order_main_product_category, gross_profit_within_365_days_excl_vat_eur, has_finished_365_days, has_finished_90_days, lifecycle_stage, net_sales_within_365_days_excl_vat_eur, net_sales_within_90_days_excl_vat_eur, number_of_orders_within_365_days, number_of_orders_within_90_days, rfm_segment}` |
| `ecommerce_inventory` | `average_number_of_units_sold_per_week`, `full_price_sell_through_rate`, `gross_margin_return_on_inventory`, `inventory_turnover_ratio`, `latest_number_of_units_on_hand`, `latest_share_of_variants_out_of_stock`, `latest_total_dead_stock_value_at_cost_excl_vat`, `latest_total_stock_value_at_cost_excl_vat`, `latest_weeks_of_stock_cover`, `number_of_units_received`, `number_of_variant_days_out_of_stock`, `opening_number_of_units_on_hand`, `sell_through_rate`, `total_estimated_lost_net_sales_excl_vat` | breakdown | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card` |
| `ecommerce_inventory` | `latest_share_of_variants_out_of_stock` | breakdown | `zero_or_null` | both | `dim_products_base__variants.{brand, color, product_category, product_subcategory, size}`; `fct_ecommerce_high_level__variant_days.{abc_grade, full_price_units_sold, is_dead_stock, units_returned, units_sold, warehouse_id}` |
| `ecommerce_inventory` | `latest_share_of_variants_out_of_stock` | filter | `counterfactual_moved` | duckdb | `fct_ecommerce_high_level__variant_days.variant_day_sk` |
| `ecommerce_inventory` | `opening_number_of_units_on_hand` | filter | `counterfactual_moved` | both | `dim_ecommerce_high_level__dates.calendar_date`; `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__variant_days.{calendar_date, is_out_of_stock, units_received}` |
| `ecommerce_inventory` | `sell_through_rate` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card` |
| `ecommerce_inventory` | `latest_share_of_variants_out_of_stock` | filter | `counterfactual_moved` | both | `dim_products_base__variants.{is_gift_card, list_price_incl_vat_eur, product_id, product_title, sku, variant_created_timestamp}`; `fct_ecommerce_high_level__variant_days.{is_out_of_stock, product_id, unit_cost_excl_vat_eur, units_received, units_sold_in_last_28_days, variant_id}` |
| `ecommerce_inventory` | `full_price_sell_through_rate` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.{cost_of_goods_sold_excl_vat_eur, expected_cost_of_goods_kept_excl_vat_eur, is_cancelled_order}`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, markdowns_excl_vat_eur, order_created_timestamp, unsent_quantity}` |
| `ecommerce_inventory` | `inventory_turnover_ratio` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_ecommerce_high_level__variant_days.is_out_of_stock`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, returned_gross_sales_excl_vat_eur, returned_quantity, unsent_quantity}` |
| `ecommerce_inventory` | `gross_margin_return_on_inventory` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_ecommerce_high_level__variant_days.is_out_of_stock`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, unsent_quantity}` |
| `ecommerce_inventory` | `number_of_variant_days_out_of_stock`, `total_estimated_lost_net_sales_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__variant_days.{full_price_units_sold, is_dead_stock, stock_value_at_cost_excl_vat_eur, units_on_hand, units_returned, units_sold}` |
| `ecommerce_inventory` | `latest_total_dead_stock_value_at_cost_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__variant_days.{full_price_units_sold, is_out_of_stock, units_received, units_returned, units_sold, units_sold_in_last_28_days}` |
| `ecommerce_inventory` | `number_of_units_received` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__variant_days.is_dead_stock` |
| `ecommerce_inventory` | `average_number_of_units_sold_per_week` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__variant_days.{is_dead_stock, is_out_of_stock, units_received}` |
| `ecommerce_inventory` | `latest_number_of_units_on_hand`, `latest_total_stock_value_at_cost_excl_vat`, `latest_weeks_of_stock_cover` | filter | `counterfactual_moved` | both | `dim_products_base__variants.is_gift_card`; `fct_ecommerce_high_level__variant_days.{is_out_of_stock, units_received}` |
| `ecommerce_inventory` | `latest_share_of_variants_out_of_stock` | filter | `refused_grouping` | postgres | `fct_ecommerce_high_level__variant_days.variant_day_sk` |
| `ecommerce_inventory` | `latest_share_of_variants_out_of_stock` | filter | `zero_or_null` | both | `dim_products_base__variants.{brand, color, product_category, product_subcategory, size}`; `fct_ecommerce_high_level__variant_days.{abc_grade, full_price_units_sold, is_dead_stock, units_returned, units_sold, warehouse_id}` |
| `ecommerce_marketing` | `acquisition_cost_payback_period_in_months`, `average_cost_per_click_excl_vat`, `click_through_rate`, `cost_per_thousand_impressions_excl_vat`, `platform_over_attribution_ratio`, `platform_return_on_ad_spend`, `profit_on_ad_spend`, `return_on_ad_spend`, `total_marketing_spend_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}` |
| `ecommerce_marketing` | `acquisition_marketing_efficiency_ratio`, `customer_acquisition_cost_excl_vat`, `marketing_efficiency_ratio` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__order_lines.is_cancelled_order`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_marketing` | `plan_total_marketing_spend_excl_vat`, `plan_variance_of_total_marketing_spend_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_marketing` | `plan_total_marketing_spend_excl_vat`, `plan_variance_of_total_marketing_spend_excl_vat` | breakdown | `one_member` | both | `fct_planning_base__daily_targets.metric_name` |
| `ecommerce_marketing` | `acquisition_cost_payback_period_in_months` | breakdown | `zero_or_null` | both | `dim_ecommerce_high_level__dates.calendar_date` |
| `ecommerce_marketing` | `customer_lifetime_value_to_acquisition_cost_ratio` | breakdown | `zero_or_null` | both | `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_ecommerce_high_level__daily_campaign_results.{ad_spend_date, ad_spend_sk, attributed_contribution_before_marketing_excl_vat_eur, attributed_net_sales_excl_vat_eur, attributed_orders, campaign_id, campaign_name, campaign_type, channel, clicks, impressions, is_paid_ads, marketing_spend_excl_vat_eur, platform, platform_conversion_value_excl_vat_eur, platform_conversions}`; `fct_marketing_base__ad_spend.{ad_spend_date, ad_spend_sk, campaign_id, campaign_name, campaign_type, channel, clicks, impressions, is_paid_ads, marketing_spend_excl_vat_eur, platform, platform_conversion_value_excl_vat_eur, platform_conversions, utm_medium, utm_source}`; `fct_orders_base__order_lines.{customer_id, customer_type, discounts_excl_vat_eur, gross_sales_excl_vat_eur, is_cancelled_order, is_full_price_item, is_gift_card, is_sold_item, markdowns_excl_vat_eur, net_sales_excl_vat_eur, order_created_date, order_created_timestamp, order_id, order_line_id, product_id, promotional_discounts_excl_vat_eur, quantity, refunded_quantity, refunds_excl_vat_eur, returned_gross_sales_excl_vat_eur, returned_quantity, sales_channel, shipping_country_code, unsent_quantity, variant_id, vat_rate}`; `fct_orders_base__orders.{cancellation_reason, channel, customer_first_order_date, customer_id, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_cancelled_timestamp, order_created_date, order_created_timestamp, order_id, order_number, order_total_incl_vat_eur, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours, transaction_fee_excl_vat_eur}`; `fct_planning_base__daily_targets.{daily_target_sk, metric_name, series, target_date, target_value}` |
| `ecommerce_marketing` | `acquisition_cost_payback_period_in_months`, `average_cost_per_click_excl_vat`, `click_through_rate`, `cost_per_thousand_impressions_excl_vat`, `platform_over_attribution_ratio`, `platform_return_on_ad_spend`, `profit_on_ad_spend`, `return_on_ad_spend`, `total_marketing_spend_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}` |
| `ecommerce_marketing` | `acquisition_marketing_efficiency_ratio` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__order_lines.{customer_type, is_cancelled_order, is_gift_card, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_marketing` | `marketing_efficiency_ratio` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, refunded_quantity, refunds_excl_vat_eur, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_marketing` | `customer_acquisition_cost_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_marketing` | `plan_total_marketing_spend_excl_vat`, `plan_variance_of_total_marketing_spend_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_marketing` | `customer_lifetime_value_to_acquisition_cost_ratio` | filter | `zero_or_null` | both | `fct_ecommerce_high_level__acquisition_cohorts.{cohort_month_start_date, customer_acquisition_cost_excl_vat_eur, gross_profit_within_365_days_per_customer_excl_vat_eur, gross_profit_within_90_days_per_customer_excl_vat_eur, has_finished_365_days, has_finished_90_days, marketing_spend_excl_vat_eur, months_to_payback, net_sales_within_365_days_per_customer_excl_vat_eur, net_sales_within_90_days_per_customer_excl_vat_eur, number_of_cohort_customers}` |
| `ecommerce_operations` | `complaint_rate`, `failed_delivery_rate`, `median_time_to_deliver_in_days`, `median_time_to_first_response_in_hours`, `median_time_to_resolve_complaint_in_hours`, `median_time_to_ship_in_hours`, `on_time_delivery_rate` | breakdown | `counterfactual_moved` | both | `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_operations` | `median_time_to_first_response_in_hours`, `median_time_to_resolve_complaint_in_hours` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{customer_type, fulfillment_status, has_discount_code, is_cancelled_order, is_failed_delivery, is_repeat_customer, order_created_timestamp, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur}` |
| `ecommerce_operations` | `median_time_to_deliver_in_days`, `on_time_delivery_rate` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_operations` | `complaint_rate`, `failed_delivery_rate`, `median_time_to_ship_in_hours` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `share_of_net_sales_with_cost_recorded` | breakdown | `complete_coverage` | both | `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__order_line_profits.{customer_type, is_first_order, is_return_window_open, order_created_date}`; `fct_orders_base__order_lines.{customer_type, is_full_price_item, order_created_date, quantity, refunded_quantity, returned_quantity, sales_channel, shipping_country_code, unsent_quantity, vat_rate}`; `fct_orders_base__orders.{channel, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_created_date, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_revenue_excl_vat_eur, transaction_fee_excl_vat_eur}` |
| `ecommerce_profit` | `total_expected_contribution_profit_excl_vat`, `total_first_order_contribution_profit_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.{has_cost_recorded, is_cancelled_order}`; `fct_orders_base__order_lines.is_cancelled_order`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `plan_variance_of_total_expected_contribution_profit_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.{has_cost_recorded, is_cancelled_order}`; `fct_orders_base__order_lines.is_cancelled_order`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_profit` | `average_expected_contribution_profit_per_order_excl_vat`, `average_order_costs_per_order_excl_vat`, `expected_contribution_margin_rate`, `first_order_contribution_to_acquisition_cost_ratio`, `gross_margin_rate`, `payment_fee_rate`, `share_of_net_sales_with_cost_recorded`, `total_cost_of_goods_sold_excl_vat`, `total_expected_contribution_before_marketing_excl_vat`, `total_expected_return_losses_excl_vat`, `total_expected_returns_excl_vat`, `total_gross_profit_excl_vat`, `total_order_costs_excl_vat`, `total_return_costs_excl_vat`, `total_shipping_revenue_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.is_cancelled_order`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `plan_total_expected_contribution_profit_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_planning_base__daily_targets.series` |
| `ecommerce_profit` | `average_expected_contribution_profit_per_order_excl_vat`, `average_order_costs_per_order_excl_vat`, `expected_contribution_margin_rate`, `first_order_contribution_to_acquisition_cost_ratio`, `gross_margin_rate`, `payment_fee_rate`, `share_of_net_sales_with_cost_recorded`, `total_cost_of_goods_sold_excl_vat`, `total_expected_contribution_before_marketing_excl_vat`, `total_expected_return_losses_excl_vat`, `total_expected_returns_excl_vat`, `total_gross_profit_excl_vat`, `total_order_costs_excl_vat`, `total_return_costs_excl_vat`, `total_shipping_revenue_excl_vat` | breakdown | `one_member` | both | `fct_ecommerce_high_level__order_line_profits.has_cost_recorded` |
| `ecommerce_profit` | `plan_total_expected_contribution_profit_excl_vat`, `plan_variance_of_total_expected_contribution_profit_excl_vat` | breakdown | `one_member` | both | `fct_planning_base__daily_targets.metric_name` |
| `ecommerce_profit` | `share_of_net_sales_with_cost_recorded` | filter | `complete_coverage` | both | `dim_ecommerce_high_level__dates.calendar_date`; `fct_ecommerce_high_level__order_line_profits.{customer_type, is_first_order, is_return_window_open, order_created_date}`; `fct_orders_base__order_lines.{customer_type, is_full_price_item, order_created_date, quantity, refunded_quantity, returned_quantity, sales_channel, shipping_country_code, unsent_quantity, vat_rate}`; `fct_orders_base__orders.{channel, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_created_date, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_revenue_excl_vat_eur, transaction_fee_excl_vat_eur}` |
| `ecommerce_profit` | `share_of_net_sales_with_cost_recorded` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.{cost_of_goods_sold_excl_vat_eur, customer_id, expected_cost_of_goods_kept_excl_vat_eur, expected_return_losses_excl_vat_eur, expected_return_rate, expected_returns_excl_vat_eur, is_cancelled_order, net_sales_excl_vat_eur, order_id, product_category, product_id, refunds_excl_vat_eur, variant_id}`; `fct_orders_base__order_lines.{customer_id, discounts_excl_vat_eur, gross_sales_excl_vat_eur, is_cancelled_order, is_gift_card, markdowns_excl_vat_eur, net_sales_excl_vat_eur, order_created_timestamp, order_id, product_id, promotional_discounts_excl_vat_eur, refunds_excl_vat_eur, returned_gross_sales_excl_vat_eur, variant_id}`; `fct_orders_base__orders.{customer_first_order_date, customer_id, is_cancelled_order, order_created_timestamp, order_id, order_number, order_total_incl_vat_eur, shipping_refunds_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours}` |
| `ecommerce_profit` | `first_order_contribution_to_acquisition_cost_ratio` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.{customer_type, is_cancelled_order}`; `fct_orders_base__order_lines.{customer_type, is_cancelled_order, is_gift_card, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `total_first_order_contribution_profit_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.{customer_type, is_cancelled_order}`; `fct_orders_base__order_lines.{customer_type, is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `total_cost_of_goods_sold_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, returned_gross_sales_excl_vat_eur, returned_quantity, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `gross_margin_rate` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `total_expected_return_losses_excl_vat`, `total_expected_returns_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `total_gross_profit_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `expected_contribution_margin_rate` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `plan_variance_of_total_expected_contribution_profit_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_profit` | `average_expected_contribution_profit_per_order_excl_vat`, `total_expected_contribution_before_marketing_excl_vat`, `total_expected_contribution_profit_excl_vat` | filter | `counterfactual_moved` | both | `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `total_return_costs_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{fulfillment_status, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_orders_base__returns.return_status` |
| `ecommerce_profit` | `total_shipping_revenue_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{fulfillment_status, is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `average_order_costs_per_order_excl_vat`, `payment_fee_rate`, `total_order_costs_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_profit` | `plan_total_expected_contribution_profit_excl_vat` | filter | `counterfactual_moved` | both | `fct_planning_base__daily_targets.series` |
| `ecommerce_returns` | `cancellation_rate`, `expected_return_rate_value`, `median_time_to_refund_in_days`, `return_rate_items`, `return_rate_value`, `share_of_returns_exchanged`, `size_return_rate_items` | breakdown | `counterfactual_moved` | both | `fct_orders_base__orders.shipping_refunds_excl_vat_eur` |
| `ecommerce_returns` | `median_time_to_refund_in_days` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.{cost_of_goods_sold_excl_vat_eur, expected_cost_of_goods_kept_excl_vat_eur, is_cancelled_order}`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, promotional_discounts_excl_vat_eur, unsent_quantity}`; `fct_orders_base__orders.{fulfillment_status, has_discount_code, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_orders_base__returns.return_status` |
| `ecommerce_returns` | `share_of_returns_exchanged` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.{cost_of_goods_sold_excl_vat_eur, expected_cost_of_goods_kept_excl_vat_eur, is_cancelled_order}`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{fulfillment_status, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_orders_base__returns.{return_received_timestamp, return_status}` |
| `ecommerce_returns` | `expected_return_rate_value` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.{is_cancelled_order, refunds_excl_vat_eur}`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, refunded_quantity, refunds_excl_vat_eur, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_returns` | `return_rate_items`, `return_rate_value`, `size_return_rate_items` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_ecommerce_high_level__order_line_profits.is_cancelled_order`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_orders_base__returns.return_status` |
| `ecommerce_returns` | `cancellation_rate` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `average_markdown_depth`, `average_number_of_items_per_order`, `average_order_value_excl_vat`, `average_sales_price_excl_vat`, `discount_rate`, `markdown_rate`, `number_of_orders`, `share_of_net_sales_at_full_price`, `share_of_net_sales_from_returning_customers`, `share_of_orders_with_discount_code`, `share_of_total_net_sales_excl_vat`, `total_discounts_excl_vat`, `total_gift_card_sales_excl_vat`, `total_gross_sales_excl_vat`, `total_markdowns_excl_vat`, `total_net_sales_before_refunds_excl_vat`, `total_net_sales_excl_vat`, `total_new_customer_net_sales_excl_vat`, `total_order_value_incl_vat`, `total_promotional_discounts_excl_vat`, `total_refunds_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_orders_base__order_lines.is_cancelled_order`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `plan_variance_of_number_of_orders`, `plan_variance_of_total_net_sales_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_orders_base__order_lines.is_cancelled_order`; `fct_orders_base__orders.{cancellation_reason, is_cancelled_order, order_cancelled_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_sales` | `total_refunds_processed_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_orders_base__refund_lines.{is_cancelled_order, is_sold_item}` |
| `ecommerce_sales` | `plan_number_of_orders`, `plan_total_net_sales_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_planning_base__daily_targets.series` |
| `ecommerce_sales` | `share_of_total_net_sales_excl_vat` | filter | `counterfactual_moved` | both | `dim_ecommerce_high_level__dates.calendar_date`; `dim_products_base__products.{brand, is_gift_card, product_category, product_id, product_subcategory, product_title}`; `fct_orders_base__order_lines.{customer_id, customer_type, discounts_excl_vat_eur, gross_sales_excl_vat_eur, is_cancelled_order, is_full_price_item, is_gift_card, markdowns_excl_vat_eur, net_sales_excl_vat_eur, order_created_date, order_created_timestamp, order_id, product_id, promotional_discounts_excl_vat_eur, quantity, refunded_quantity, refunds_excl_vat_eur, returned_gross_sales_excl_vat_eur, returned_quantity, sales_channel, shipping_country_code, unsent_quantity, variant_id, vat_rate}`; `fct_orders_base__orders.{channel, customer_first_order_date, customer_id, customer_type, financial_status, fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_early_order, is_failed_delivery, is_first_order, is_identified_customer, is_online_shop_order, is_repeat_customer, landing_utm_campaign, landing_utm_medium, landing_utm_source, location_id, order_created_date, order_created_timestamp, order_id, order_number, order_total_incl_vat_eur, sales_channel, shipping_country_code, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours, transaction_fee_excl_vat_eur}` |
| `ecommerce_sales` | `total_new_customer_net_sales_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{customer_type, is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{customer_type, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `average_markdown_depth` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_full_price_item, is_gift_card, order_created_timestamp, promotional_discounts_excl_vat_eur, returned_gross_sales_excl_vat_eur, returned_quantity, unsent_quantity}`; `fct_orders_base__orders.{fulfillment_status, has_discount_code, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur}` |
| `ecommerce_sales` | `total_markdowns_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_full_price_item, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `share_of_net_sales_from_returning_customers` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, refunded_quantity, refunds_excl_vat_eur, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `plan_variance_of_total_net_sales_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, refunded_quantity, refunds_excl_vat_eur, unsent_quantity}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_sales` | `total_promotional_discounts_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp, unsent_quantity}`; `fct_orders_base__orders.{fulfillment_status, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `total_discounts_excl_vat`, `total_refunds_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `average_sales_price_excl_vat`, `discount_rate`, `markdown_rate`, `share_of_net_sales_at_full_price`, `total_gross_sales_excl_vat`, `total_net_sales_before_refunds_excl_vat`, `total_net_sales_excl_vat` | filter | `counterfactual_moved` | both | `dim_products_base__products.is_gift_card`; `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `total_gift_card_sales_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__order_lines.{discounts_excl_vat_eur, is_cancelled_order, is_full_price_item, is_sold_item, markdowns_excl_vat_eur, order_created_timestamp, promotional_discounts_excl_vat_eur, quantity, refunded_quantity, refunds_excl_vat_eur, returned_gross_sales_excl_vat_eur, returned_quantity, unsent_quantity}`; `fct_orders_base__orders.{fulfillment_status, has_discount_code, is_cancelled_order, is_failed_delivery, order_created_timestamp, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur}` |
| `ecommerce_sales` | `average_number_of_items_per_order`, `average_order_value_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__order_lines.{is_cancelled_order, order_created_timestamp}`; `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `number_of_orders`, `share_of_orders_with_discount_code`, `total_order_value_incl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}` |
| `ecommerce_sales` | `plan_variance_of_number_of_orders` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{is_cancelled_order, order_created_timestamp, shipping_refunds_excl_vat_eur}`; `fct_planning_base__daily_targets.series` |
| `ecommerce_sales` | `total_refunds_processed_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__refund_lines.{is_cancelled_order, is_sold_item, refund_created_timestamp}` |
| `ecommerce_sales` | `plan_number_of_orders`, `plan_total_net_sales_excl_vat` | filter | `counterfactual_moved` | both | `fct_planning_base__daily_targets.series` |
| `ecommerce_site` | `average_net_sales_per_session_excl_vat` | breakdown | `counterfactual_moved` | both | `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card}` |
| `ecommerce_site` | `store_conversion_rate` | breakdown | `counterfactual_moved` | both | `fct_orders_base__orders.{cancellation_reason, fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_failed_delivery, is_online_shop_order, landing_utm_campaign, landing_utm_medium, landing_utm_source, order_cancelled_timestamp, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur, time_to_deliver_in_days, time_to_ship_in_hours}` |
| `ecommerce_site` | `average_net_sales_per_session_excl_vat` | breakdown | `one_member` | both | `fct_orders_base__order_lines.is_sold_item` |
| `ecommerce_site` | `store_conversion_rate` | breakdown | `one_member` | both | `fct_orders_base__orders.{channel, sales_channel}` |
| `ecommerce_site` | `average_net_sales_per_session_excl_vat` | filter | `counterfactual_moved` | both | `fct_orders_base__order_lines.{is_cancelled_order, is_gift_card, order_created_timestamp}` |
| `ecommerce_site` | `store_conversion_rate` | filter | `counterfactual_moved` | both | `fct_orders_base__orders.{fulfillment_status, has_discount_code, is_ad_order, is_cancelled_order, is_delivered_on_time, is_delivered_order, is_failed_delivery, is_online_shop_order, order_created_timestamp, shipping_price_excl_vat_eur, shipping_refunds_excl_vat_eur, shipping_revenue_excl_vat_eur}` |

<!-- filter-oracle:end -->

## Pages compiled ahead, 12 December 2026

A cold read of a page nobody read under the current definitions compiled each
query twice on its critical path: the api's own compile, which proves the SQL
before anfra runs anything, then anfra's compile inside `/core.query`. On the
template's Profit page after a restart with the compiled SQL emptied, that
was 26 compiles for 13 queries and 0.7 to 1.3 s of compile on a 2.3 to 2.9 s
read. The boot recompile only replays stored requests, and the answer
warm-up reads for reader shapes it knows, so neither covered such a page.

- **What it compiles.** The badges of the rail, then every page's default
  read, planned as a person's open page plans it, planned and deferred
  queries both, then compiled only
  (`apps/api/src/services/compile-pages-ahead.ts`). No row is read and no
  answer kept. Last, since 14 December, the series of every trend metric a page
  does not open on, as the browser asks for it once a reader picks the metric:
  two queries a metric where the page compares. They are compiled and never
  warmed, because warming them costs two queries a metric for every reader
  shape, and a compile serves every shape.
- **As whom.** `compile_ahead`, a reserved service account with no roles and
  no attributes, through catalog and page services of its own that decide and
  audit for it alone (`docs/security/threat_model.md`, "Every page's default
  read, planned ahead"). It is not a person's shape: the compiled SQL key
  holds no mask set, and an unscoped reader's key holds the page's input
  unchanged, so one compile serves every reader without a row rule.
- **When.** At boot, inside the boot compile's 20 seconds and before the
  stored requests, and after each passed catalog sync or change of the runs
  in force, looked at every 15 seconds. Once in the 15 minutes before 00:00
  UTC it plans every page as of the next day and compiles those queries: a
  page's periods end on its day, so each day's reads are new queries, and
  without this pass the day's first reader compiled them all (13 api
  compiles and 3.0 s on a 13-query page in a running api on a quiet 12-core
  test VM). SQL with fixed dates is kept now under its key without a day;
  SQL keyed by its day is compiled from the next day's start, as the
  midnight compile of stored requests does. A deploy inside that window
  compiles the next day's again. It plans a page and starts a compile only
  while no reader waits for anfra. The boot's pass leaves the trends' other
  metrics out, since the api waits for it before it serves, for up to 20
  seconds; a pass of their own compiles them once the boot's compiles have
  ended. Every pass over the pages after the boot's leaves one anfra process
  free where there is more than one, so a reader who comes while it compiles
  is sent there.
- **What it keeps.** Each page query's SQL, stored as if read six days ago:
  it never outranks what readers asked, and a page nobody reads leaves the
  store after a day unless a pass compiles it again.
- **On record.** One `audit_event` row a pass, action `compile_ahead`, written
  when the pass settles, with `status` `error` if it stopped on one. No usage
  count reads it.

What it left: anfra still compiled each query inside `/core.query`, hit or
miss, 42 to 611 ms a query on Profit. The next section removes that.

When this stops being right: when anfra keeps its own compiles across
processes (check its roadmap), or when a project's pages send more queries
than one pass's budget, 200 per anfra process.

## anfra runs the SQL it compiled, 14 December 2026

A governed read compiled its AQL twice: once for the api to prove, and once
more inside `/core.query` to run. The api now sends the SQL it proved, so
anfra runs it as it is. It changed load-bearing rule 4, with Martin's
go-ahead. The design, what was measured and the options not taken:
`docs/specs/2026-12-13-run-compiled-sql.md`; the controls:
`docs/security/threat_model.md`, "Run the SQL anfra compiled".

- **Only anfra's own SQL, for the same request**, from this process or from a
  `compiled_sql` row under a MAC. Everything else runs as AQL, as before.
- **A MAC rather than this process's memory alone**, because a deploy
  restarts the api: without it every deploy would bring the second compile
  back until the next publish or midnight.
- **Held SQL is compiled again after it ran**, once per key and process,
  which catches a compile key that missed an input. Until 14 December every
  run did that check, on the reader's time.

When this stops being right:
- anfra offers a compile-then-run handle of its own
  ([anfra#199](https://github.com/holistics/anfra/issues/199)), which gives the
  same gain with rule 4 as it was: switch to it.
- anfra's query cache is turned on (`ANFRA_QUERY_CACHE_ENABLED`): SQL runs are
  cached by their text with no dataset, so a clean by dataset misses them.
- The core serves the api under anfra's own data permissions: SQL runs only
  for an ungoverned caller.
- A project may name a data source other than `serve`.

## Plans and definitions read before the api listens, 14 December 2026

The first page read after a restart of the api was slow with every answer kept.
Profit took 994 ms on the example project, against 336 ms once all was warm. No
time went to anfra or the warehouse. The api parsed today's kept plans beside
that first read, which held up its sign-in, rate limit and Postgres calls.

The api now parses those plans before it listens, and reads each served
dataset's definitions from anfra then too. Every query waits for its dataset's
definitions before it runs. They are read again, in the background, after a
catalog sync and after an anfra process restarts. The api waits for both at
most 2 seconds, so a slow or stopped anfra never keeps it from starting.

Parsing first, tried alone, took that read to 433 ms and the start from 9.5 to
9.9 seconds.

When this stops being right: a project's kept plans take longer than the 2
seconds to parse. The rest is then parsed beside the first readers again, so
parse in a worker thread instead.

## An interval join beside a plain one, 19 December 2026

A list of rows takes a column of another model only where one way leads there. An
interval join (`many_to_many`) makes a way unsure only where it joins the same two
models as a step of that way. Elsewhere it is ignored.

anfra 0.26.0 ranks a way over an interval join below every way without one, however
short and wherever it is written. The one exception is an interval join between the
two models of a plain join: anfra takes the one written first in `relationships:`.
`apps/cli/tests/semantic_rules/test_rows_ways_against_anfra.py` compiles each shape
on the pinned anfra.

- Counting every interval join was refused. Memberships in force on a day lead from
  the dates to the customers, so every order would lose its customer's name.
- The written order is not used. The catalog does not hold it, and moving a line
  would change a name without a sign.
- An inactive interval join does not count. A metric can switch one on only by its
  name, and then its list takes no column of another model at all.

The catalog job writes `interval_joins` beside `uncatalogued_joins`: the pairs only
interval joins join, each with whether one is active. A catalog from an older runner
has none, so there every such pair counts as one more way until the job runs.

When this stops being right: the test fails on a new anfra pin, or the catalog holds
the order in which a dataset writes its joins.

## Measures that count the same thing by different joins, 23 December 2026

**Two measures that anfra would answer wrong beside each other do not go into one
query.** A page's tiles, goals and the values in the guide read them in queries of
their own, and so do a table and a profit and loss statement. Any other query, from
MCP, the CLI, a report, an app's read or a page's own script, is refused with
`measures_not_together`, and the refusal lists the measures of each query to send
instead. The rows behind a number are then listed without a count beside the number.

**What goes wrong.** Rent is added up over the days a rent is in force. Sales up
to the last day pick that day. Both look at the days, through different facts.
Under a filter on one shop, anfra 0.30.0 works out once which days are left, by
the first measure's joins, and uses them for both:

| Asked, for one shop | Rent | Sales to date |
|---|---:|---:|
| each alone | 150 | 2,100 |
| sales, then rent | 60 | 2,100 |
| rent, then sales | 150 | 600 |

A shop with no sales gets no rent at all. No warning comes with it. Shops counted
through orders and through ad spend do the same under a date filter alone. anfra
0.28.0 and 0.29.0 give the same wrong answers. It is reported as
[holistics/anfra#267](https://github.com/holistics/anfra/issues/267), and the rule
can go once a release with that fix is pinned.

**The rule** (`apps/api/src/services/shared-lists.ts`). For each model that a filter,
breakdown or row rule names, it takes the best way to what the measure counts. A
condition counts too, for the part it stands around: one the query writes and one
inside a definition. A filter on a field a
measure leaves out with `of_all` does not count for it; a condition written around it
still does, which can keep apart what anfra answers right. A dimension taken from
another model counts as that model too.

The way matters only where it goes back across a fact: from an order to its shop
over a two-way join, or from a rent to its days over an interval join. There anfra
lists what is left. If both measures use such a list of the same model and reach it
by different joins, they go apart.

An interval join can be written from either side, so its day is the side other
joins name as their one. Where they do not tell, both ways count.

These share a query, since anfra answers them right:

- shops counted through orders beside all shops, which no filter reaches
- a condition on one of two measures and none on the other
- a fact joined to the same shops two ways, such as by buyer and by receiver
- a fact by its own day beside the same fact over a range of days
- two measures that switch no join; a dataset without a switch is not looked at

These go apart although anfra answers them right today: two measures with
different conditions on the same model, as rent for shop A beside sales for shop B.
anfra keeps their lists apart only because the conditions are written
differently, and the rule does not rely on that.

**One measure can hold both.** Rent plus sales to date as one metric is wrong even
alone, and no split helps. It is refused with `measure_counts_two_ways`.

**A join nobody can read.** On a page, the measure gets a query of its own. So does
every measure where the dataset's definitions cannot be read. A direct query runs, with `warnings_not_checked` naming the measure: a refusal
would stop questions that are answered right today.

The same warning comes where a query takes more than 500,000 steps to check, names
a measure the api does not know, holds such measures in one of several explores, has a
`relationships` block of its own, or asks for measures without an explore.

**A metric used as a filter is not looked at.** anfra 0.28.0 answered
`sales_to_date` right under `rent > 1` by shop, by town and in total, and `rent` under
`sales_to_date > 1` by town. This was tried by hand; no test holds it.

**A goal no query answers right** is shown without numbers, as unavailable with
`measure_counts_two_ways`. The other goals keep theirs.

**Queries that split for this do not count toward a page's limit of 40.** The
author did not write them and cannot take them out. The split page holds at most
120.

**`mb check` does not say it.** anfra compiles such a query without an error, and
the rule would need a second copy in Python. The first read of the page through
the api shows the refusal, on a dev stack too.

**A table with two such columns is asked for in two queries** and their rows are
joined, since 25 December 2026. Until then it was refused. The next section says
how, and when a table still shows the refusal. On one real project, none of 720
page queries was such a table, and the rule split one query, the one that was wrong.
Of 307 pairs of its metrics asked under single filters, 5 were wrong, and the rule
kept all 5 apart.

**Not done:** adding a condition that is always true to the second measure. anfra
then keeps two lists, but only because it compares the text of the filters. A
later version may compare what they mean, and the wrong numbers would come back
without a sign.

`apps/api/test/shared-lists-cases.json` holds an invented shop and the cases.
`test_shared_lists_against_anfra.py` asks the pinned anfra, and
`shared-lists.test.ts` holds the rule to the same answers.

When this stops being right: the first of those tests fails on a new anfra pin
because the cases are answered right. Then this rule and
`measure_counts_two_ways` go. `measures_not_together` and the split stay for as long
as the next section needs them.

## A total the breakdown does not split, 25 December 2026

**A measure the breakdown does not split keeps its total in every row, or it goes
into a query of its own.** Ad spend has no order, so ad spend by order is one total
that every order repeats. Beside measures with rows of their own, anfra 0.28.0 can
leave it out of some of the rows, without a warning.

**What goes wrong.** In the sample shop, four metrics by order:

| Asked, for one order | Alone | All four in one query |
|---|---:|---:|
| marketing spend | the total | empty |
| its variance from plan | -0.134 | -1 |

anfra makes one list of rows per filter: here one of orders with net sales, one of
new customers' orders. It joins the total to the first list with a `CROSS JOIN`, and
adds the later lists with a `FULL JOIN`. An order that only a later list holds never
met the total. With two breakdowns, such as month and order, spend has a month. It
then joins on the month alone, and the same orders lose it without a `CROSS JOIN`.

**The rule reads the SQL anfra compiled** (`apps/api/src/services/lost-totals.ts`).
A query with a breakdown and two or more measures is compiled first, read, and only then
run. No other query can hold the fault, so no other is compiled first for this.

The joins of the catalog cannot decide this one. They tell that spend has no order. They do
not tell how many lists anfra makes or which comes first: that depends on the text of each
filter and on the order of the measures. The SQL says both. The parse tree is the one the
row, masking and function proofs already read, and a query without a `FULL JOIN` is not
looked at. SQL that has one and that the rule cannot read runs, and its answer carries
`warnings_not_checked`.

The rule comes after the row, masking and function proofs, and after masking has decided
what each measure may show. A reader who may not see a metric gets that refusal, and does
not learn which metrics share a list with it.

A measure loses a total when a list joined after the total has rows of its own and
splits by more. A `CROSS JOIN` before a `FULL JOIN` alone is not the rule, since it
also marks answers that are right. These stay one query:

- totals beside other totals
- a total beside measures that share one list
- a total that stands after every list
- a share of a total, whose own rows all stand in lists before that total

**A total goes into a query of its own.** Beside others it stands in their rows only,
so a row from another query would still lack it after the join. Asked alone, it fills in
the rows the other queries bring. Totals that the same breakdowns split share that query.
Others do not: beside spend by day, a total without a day would be empty on a day that only
spend has.

A total that some of the breakdowns split also gets a row for each of its values that no
other row has, as one query gives it: a day with spend and no orders stands there with its
spend and no order. A total that no breakdown splits gets no row of its own. One query
joins it to the first list with a `CROSS JOIN`, which answers none where that list is empty.

It fills them by the breakdowns that split it, which the SQL names, and not by the whole
row. Spend by month and order fills by month. A total asked alone can lack a row the
others have, such as orders whose customer is not in the customer table, or orders of
another period. It holds for those rows too. A month without spend stays empty: asked
alone, spend has a row for every month it holds, even one without orders (four questions
over 62 days, by day). Should a total differ between two rows that
these breakdowns say are one, the rows are not joined and the refusal stands.

The other measures go into as few queries as keep every value. The rule works out
the order of the lists as anfra does: the first list with a breakdown, then the
others as the measures name them. On 912 queries of the sample shop that order was
the one in the SQL. Each query asked apart is compiled and checked again, so a wrong
guess ends in a refusal and not in a wrong number.

A query that sorts by a measure is asked apart without that sort, since only one of the
queries has the measure. The joined rows are sorted instead.

**Who asks again** (`apps/api/src/services/apart-answer.ts`). The refusal is the one
above, `measures_not_together`, with a `rule` that names this cause. A direct query
gets it with the queries to send instead. A page, its files and a goal send
those queries themselves, one after another, and join the rows by their breakdowns. A
block that sends its own query from the browser reads the same queries from the refusal
(`apart`, `apps/web/src/pages/apart.ts`) and joins them with the same function.
Each is a query like any other: decided, masked, proved, run, kept and audited by
itself. An answer joined this way has no stored result, so a table's CSV is made in
the browser.

The refusal stands where the rows cannot be matched for sure: an answer that is
cut, a breakdown masked for the reader, or two rows that read the same. It also stands
for a table drawn by a script, which reads one stored result, and for a bridge in a page
export, whose grant is for the text of the whole query.

A metric's own page reads each total from any row that has it, so it asks as before.

**What it costs.** Of the 33 questions with a breakdown on the sample shop's pages,
one splits: the return reasons on the operations page. The sample data has no row it
answers wrong today. A reason with refunds and nothing returned would have no return
rate by value, and the SQL cannot tell whether such a row will come. A question that
splits costs one compile that does not run, and its queries instead of one.

**It also refuses questions that are right, and we keep that**, since 26 December 2026.
Return rate by value counts every return of a sold item, and return rate by items only
those that came back. The second list's filters contain the first's, so asked in that
order no row lacks the total. The rule does not compare filters, so it refuses both orders.
Both were asked by return reason for 90 single days of the sample shop, 77 rows:

| Order | Rows unlike the measures asked alone |
|---|---|
| value, items | 2, which show 0 items where items alone has no row |
| items, value | 2, which are missing, where value alone has the row and reads 0 |

A refusal that names the two queries to send is better than an answer that depends on the
order two measures are written in. Look at it again if people or assistants meet the
refusal often in direct questions. The sample shop's question on why items come back is
two questions for this reason, and `test_the_api_answers_every_sample_question` asks the
api all of them.

A question that is right pays for the compile before the run, once: the SQL is then run as
it is, without a second compile. On the sample shop in DuckDB, on a shared test server, the
median of a first read rose by about 20 ms, from 165 to 186 ms and from 137 to 156 ms (two
questions, 116 reads each way). With six at a time, as on a page, it rose by 7 and 11 ms on
416 and 448 ms. Nothing is added where the SQL is kept already, as for a page's default view
("Pages compiled ahead"), nor in a project with tags or row rules, which proves every query
first. The alternative was to read the SQL only once the warehouse had run it. A query that
is refused would then cost a whole run on every read.

**Not done: a measure that loses its own total.** A variance from plan is worked out
from two lists and a total, and can lose the total even when it is asked alone. No
split helps. It is answered as anfra answers it, as before, and without a warning: a
known fault, named in the changelog.

**Not done: totals alone that different breakdowns split.** A count of all shops, then spend,
by day and order, with nothing the order splits: the count is empty on a day with spend and
no orders, in one query and after the join. Asked alone, it has no row for that day, and no
query is there to say which rows it should fill. Named after spend, it is right in one query.
With three breakdowns the same happens to a total that fewer of them split, such as one by
month beside one by month and shop.

**How it was checked.** 1,137 questions of the sample shop were asked whole, apart and
joined, and every value was compared with the measure asked alone. No value was lost or
changed in a query the rule let through, nor in a joined answer. Of the 344 it
splits, 67 had such a value. The others have the same SQL and no such row today. This ran
once, before the review of the change, and compared values only: it did not see that a
joined answer left out the rows only a total has. The cases in `apart.test.ts` and
`lost-totals.test.ts` hold what the review changed.

**Not done: anfra's `NO_SLICE` warning as the sign.** It says that a breakdown does
not split a measure. It does not say whether the total is lost, and refusing on it
would split tables that are right.

The cases under `totals` in `apps/api/test/shared-lists-cases.json` hold the SQL.
`test_shared_lists_against_anfra.py` holds the SQL and the answers to the pinned
anfra, and `lost-totals.test.ts` holds the rule to them.

When this stops being right: that Python test fails on a new anfra pin. If its SQL
changed and the wrong cases are still wrong, record the new SQL and check the rule. If
anfra answers them right, `lost-totals.ts` and its part of the refusal go.

## A week compares with a week on a metric's own page, 1 January 2027

Weeks are compared with the same week 52 weeks earlier, so weekdays line up.
Up to 0.10.0 a metric's values view moved every row by one year. A year is 52
weeks and a day or two, so a moved week took days of two weeks. On the sample
shop, with anfra 0.30.0:

- The closing stock of each week stood one week off, and the last point was two
  weeks added up: 4,972 units, which is 2,481 and 2,491. An opening stock had
  the same fault in its first point.
- A sum read seven days that began on another weekday.
- The previous period had the same fault where its days are not whole weeks.
- By month, a previous period in days had it too. The opening stock of July 2026
  stood against 5,116 units, twice the 2,558 that were there.

The view now has two shifts (`pointShift` and `valuesAql` in
`apps/api/src/services/metric-values-data.ts`):

| What compares | Against last year | Against the previous period |
|---|---|---|
| A point by week | 364 days back | 364 days back for each year of 12 or 24 months; else the fewest whole weeks that hold both the view's days and the period before: 91 days for 90, 35 for 1 to 31 March against February |
| A point by month | 1 year back | the fewest whole months that share no day with a period in days: 3 months for 90 days; a period in months, its own length |
| A point by day | 1 year back | the period's own length back |
| The headline, and a member's total in the breakdown | 1 year back | the period's own length back |

- **The headline keeps the exact days.** It is one number over the whole period,
  so no week or month has to line up, and it reads the same by day, week or month.
  The points of a comparison line by week, or by month against a period in days,
  therefore need not add up to it.
- **Whole years are 52 weeks each.** The year before 12 months is last year, so both
  comparisons draw one line under one headline. The fewest whole weeks that hold 12
  months are 53, which drew another line. Twelve months are a day or two longer than
  52 weeks, so the line's last days can be the view's first. Each point is still one week.
- **The longer of the two decides.** Periods in months differ in length. Moved by the 28
  days of February, 1 to 31 March would meet weeks that end on 3 March, inside the view.
  So three months to 31 July go 98 days back, and six to 31 December 189.
- **A month in days keeps its days.** In the 90 days to 31 December 2026, 3 to 31
  October meets 3 to 31 July, and December meets September. Where the view ends on the
  last day of a short month, the month it meets ends on that day of the month too: 1 to
  28 February meets 1 to 28 November. A previous period in months does the same.
- **Each shift has its own history.** A comparison is left out where its first day
  is before the metric's first day. So a line may have one where the headline has
  none, and the other way round, and neither reads a part of a period.
- **An opening figure's headline is the exact period's too.** A metric tagged
  `rollup:first` takes its headline from the first point. Where the points have a shift
  of their own, it now takes the comparison from the exact period's total, which is that
  period's first value.
- **Pages use the same 52 weeks** (`yearEarlier` in
  `packages/charts/src/page-filters.ts`), and so do alerts by week.
- **A day is never two days.** From the last day of February 2025, a year back is
  both 28 and 29 February 2024. anfra keeps only the day that leads there and back
  again, so 29 February has no day to stand against, and the last days of a long
  month have none in a shorter one. Under row rules, each such day reads the
  shorter month's last day instead.

This stops being right when anfra can shift a grain by whole steps of its own.

## Answers warmed before readers ask, 11 December 2026

The first read after a publish, a catalog sync, a new UTC day or a restart used
to wait on anfra for every query of the page. The api now reads every page's
default state ahead of time, once per reader shape, into the kept answers
(`apps/api/src/services/answer-warm-up.ts`).

- **What it reads.** What a visit with no filter set asks for. First the
  rail's badges, which stand beside every page, and the home's key numbers,
  each only where the web app serves the pages or the home.
  Then every page in the catalog, the most viewed in the last 7
  days first (`recent_visit`), planned as a person's open page. Then each read
  that REST, MCP, the CLI or a report asked at least twice since start, the
  most repeated first. Pages are read whole, so their queries are not repeated one by one.
- **One list with the browser.** An answer is found only under the exact text
  the browser sends, so the page read's body, the badges' queries, the choice
  of key numbers and how a tile reads them are built by the functions the web
  app builds them with (`packages/charts/src/page-queries.ts`, read by
  `apps/api/src/services/visit-queries.ts`). `visit-queries.test.tsx` in the
  web app fails when opening a page or pointing at a KPI asks for anything
  else, and `visit-queries.test.ts` and `compile-pages-ahead.test.ts` in the
  api fail when the warm-up or the compile ahead ask for anything else.
- **What it leaves cold.** A KPI's prior period, one query for every KPI with
  a sparkline on every page, is compiled ahead and read on the first hover.
  So is each metric of a trend the page does not open on, read once picked.
  Filter values, further table rows, a map or pivot on
  another metric and a person's own pins are read when asked for. A key
  number's second query is written from its first one's answer, so it can be
  warmed but not compiled ahead.
- **For whom.** One service account per reader shape, the roles and attributes
  that decide row rules and masking. Shapes come from readers seen since
  start, then from the people and service accounts who read data in the last 7
  days (`recentReaderShapes`): a person's roles and attributes as the access
  rules resolve them now, a service account's as declared. At most 50 a pass.
  When the query that lists recent readers fails, a full pass waits: one look,
  then twice as long after each failure in a row, up to 5 minutes, and from
  none again once it answers. The first failure of a streak is logged as a
  warning and the recovery as info.
- **When.** At start, then whenever the runs in force, the newest passed
  catalog sync or the UTC day changes, looked at every 15 seconds. A reader of
  a new shape has that shape alone warmed at the next look. A fresh deployment
  has no reading history, so its first pass warms nothing until someone reads.
  Until 12 December 2026 the shapes came from `access_assignment` behind a
  setting nothing set, so every start warmed no shape at all, and a restart
  left pages cold for each reader until they read once.
- **When anfra fails.** A look while anfra fails its health check reads
  nothing, so a start beside a restarting anfra waits for it, and a pass stops
  when the check fails, leaving the rest, repeated reads included, to be read
  again. A page read whose engine failed for any query (an error line of
  status 500 or more) kept no answer for it, so that page is read again for
  that shape at a later look; so is one the warm account's own rate limit
  stopped (429). The first wait is one look, and each round that fails again
  doubles it, up to 10 minutes, while the same generation, catalog and day are
  served. After 6 failures in a row, about 8 minutes, the page waits for the
  next generation. Any other refusal is what a reader of that shape gets too,
  so it is not read again. Until 12 December 2026 a failed read counted as
  warm, and a pass at start that ran before anfra answered left every page
  cold until the next publish.
- **A reader asking while it reads.** A reader whose answer a read of its
  shape is computing at anfra waits for that read, then is served what it
  kept, through its own proof and masking (`answer-flights.ts`). So a reader
  just after a start is not one more run beside the warm-up's. It joins only a
  run anfra admitted, never one still queued in the background lane, and
  never a read whose answer cannot be kept.
- **How hard.** Page by page with each page read for every shape, in the
  background admission lane, with a pause of 500 ms divided by the anfra
  slots between reads. A read starts only while no query waits for anfra and
  half the slots are free, and up to one read per two page-read gates' worth
  of slots runs at once: one below 12 slots, four at 24. Each read is decided
  and audited as its own service account, which takes no query rate token.
  Until 13 December 2026 each shape waited 1.1 s per dataset it read, under
  the 60 tokens a minute each principal has, and read one page at a time. A
  pass of 43 pages took 70 to 77 s on a larger real project, and the pass
  after the catalog sync that follows each publish took as long, though a
  sync that changes no definition changes no kept answer's key (the runs, the
  dataset's compile digest and the day).

When this stops being right: when the shapes outgrow 50, when a pass takes
longer than the time between publishes, or when anfra keeps results of its
own across a publish (check its roadmap first), the warm-up should read fewer
shapes or hand the job to anfra.
