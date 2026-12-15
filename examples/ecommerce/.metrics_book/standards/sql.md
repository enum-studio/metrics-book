# SQL and dbt

If `.metrics_book/conventions.md` exists, read it first.
It changes only the style rules it lists, counts only when `mb check` passes,
and never overrides the core rules.

Use this standard for `templates/*/transform/` and a project's `transform/`.
It defines Metrics Book's SQL conventions for DuckDB, with dbt macros for
portability across warehouses. Choose models with `modeling.md`; write them
with this file. Checks appear at the end.

Examples use the e-commerce template; `docs/design/ecommerce_marts.md`
defines what its models compute.

## Principles

- Apply the conventions carefully, with practical judgment.
- Give every model the same style so a reader can follow unfamiliar code.
- Let the arrangement of the SQL explain its purpose. Add a comment when
  the arrangement alone cannot explain it.
- Place logic as early in the pipeline as its inputs allow.

## Packages

Keep a topic's staging, intermediate and mart models in one package under
`models/`. Make each topic understandable without reading the others.
Do not name a package folder `staging`, `intermediate` or `marts`.

| Kind | Name | Allowed inputs | Responsibility |
|---|---|---|---|
| base | `<topic>_base` | sources via the package's staging models | a topic's complete path from raw data to marts |
| high-level | `<topic>_high_level` | only base-package marts | work that combines several base packages |

- Source access belongs exclusively to staging models in base packages.
- Staging and intermediate models are private to their package.
- The conversion rate base package, `conversion_rates_base`, holds the
  exchange rates. Its mart `dim_conversion_rates_base__exchange_rates` is the
  one mart a base package reads from another, and only through the
  conversion macros, in its `int_<package>__<entity>_convert_to_<currency>`
  models.
- Calculate anything that needs only one base package's data in that
  package. Do not move it to a high-level package.
- Add a data science package only for statistical or machine-learning
  models. The e-commerce template does not need one.

The template contains `orders_base`, `products_base`, `customers_base`,
`marketing_base`, `web_analytics_base`, `inventory_base`, `service_base`,
`stores_base`, `planning_base`, `conversion_rates_base` and
`ecommerce_high_level`.

Give each layer a folder and a yml file with that folder's name:

```
models/inventory_base/
  staging/        stg_ SQL files, staging.yml
  intermediate/   int_ SQL files, intermediate.yml
  marts/          fct_ and dim_ SQL files, marts.yml
seeds/inventory_base/
  seed_inventory_base__<topic>.csv
```

Subfolders are allowed only within `intermediate/`. Include a step number
in each subfolder's name (File names). `mb check` requires the path
`models/<package>/<layer>/`, with the package and layer prefix matching the
model's name. Installed templates use that layout beneath
`models/templates/<id>/`. A mart without a package is the exception: put it
in `models/marts/` (File names).

Declare a source once at `models/sources/<source>/sources.yml`, outside the
packages. Several packages may consume it; nine base packages use the
e-commerce template's `sample_ecommerce` source.

Set source freshness with `loaded_at_query` using dlt's load records:
take the latest `inserted_at` from the source schema's `_dlt_loads` rows
with `status = 0`. This single query covers all tables, including nested
tables without `_dlt_load_id`. Set `warn_after` to 26 hours and `error_after`
to 50 hours. This gives a daily load some slack.

## Layers

| Prefix | Directory | Role |
|---|---|---|
| `stg_` | `staging/` | Base packages only. A source model cleans one raw table and may select from `source()`. A filler maps source data into a contract. A contract unions its registered fillers and selects from no `source()`. |
| `int_` | `intermediate/` | Perform one step on the way to a mart. Split a large `fct_` or `dim_` into these steps, or share a step between marts. |
| `fct_` | `marts/` | Deliver measured events at one row per occurrence, such as a stock receipt, order line or refund. Ready for use. |
| `dim_` | `marts/` | Deliver descriptions of entities at one row per entity, such as a store or customer. Ready for use. |
| `seed_` | `seeds/` | Store a small reference table in git for `dbt seed` to load. Only base packages have seeds, and one project seed: the evaluator exceptions seed below. |

Outside staging, read model inputs exclusively with `ref()`.

**The layer directory determines schema and materialization.** Project and
template models use the same schemas: `staging`, `intermediate` and `marts`.
The project's `macros/generate_schema_name.sql` derives the layer from the
path; the warehouse determines a mart's schema. Materialize staging as
`view` and intermediate as `table`. Marts are `table`, or `incremental` for a
large fact, on every warehouse. On `duckdb` the shipped `generate_database_name`
builds them as tables of the lake, which writes zstd Parquet itself
(`performance.md`, Builds). A folder pattern in `dbt_project.yml` cannot
express this configuration. Start the layer's yml with shared config and
merge it into every model:

```yaml
anchors:
  - &layer
    materialized: view

models:
  - name: stg_inventory_base__sample_ecommerce_stock_receipts
    config: *layer
```

Merge model-specific settings with the anchor, for example
`config: {<<: *layer, contract: {enforced: true}}`.
The ecommerce template groups its topic packages under `base_packages/` and
`high_level_packages/`. The package and layer names below those folders follow
the same rules as a project with a flat package layout.

Template models retain the package and layer paths beneath
`models/templates/<id>/`. Their own yml supplies this config and the dbt tag
`template:<id>` alongside the materialization. Keep package and template
names out of `dbt_project.yml`.

### Groups

A project declares its domains in `access/domains.yml`, and each becomes a dbt
group. `mb domains sync` writes them into `_groups.yml` in the first of the
project's `model-paths` (`transform/models/_groups.yml`). Never edit that file
by hand: `mb check` refuses a copy that differs (`domains.groups_stale`), and it
does so before dbt parse, whose own error on an undefined group would come
first otherwise.

Set a model's domain with `+group: <domain>` on a folder in `dbt_project.yml`,
or `config(group=...)` on one model. Only a model, seed or snapshot has a
group; a source table names its domain with `config: {meta: {domain: <domain>}}`.
Until a domain is restricted, a group only organizes its models. Leave
`access: private` out: the default `protected` stays.

## File names

Name models so readers understand them before opening them. Apply these
rules from the start: renaming also affects dependent models.

Every file follows these conventions:

- Use lowercase snake_case, such as
  `int_orders_base__find_first_orders.sql`, rather than
  `IntOrdersBaseFindFirstOrders.sql`.
- Use plural nouns: `find_first_orders`, rather than `find_first_order`.
- Put `__` immediately after the package name. Use no other double underscore.

| Layer | Naming form | Sample name |
|---|---|---|
| Staging contract | `stg_<package>__<entity>` | `stg_orders_base__orders` |
| Source staging or filler | `stg_<package>__<source>_<table>` (entity for a filler) | `stg_inventory_base__sample_ecommerce_stock_receipts` |
| Intermediate | `int_<package>__<verb>_<context>`, or `int_<package>__<objects>_<verb>_<context>` | `int_orders_base__find_first_orders` |
| Fact | `fct_<package>__<objects>` | `fct_inventory_base__stock_receipts` |
| Dimension | `dim_<package>__<objects>` | `dim_products_base__variants` |
| Seed | `seed_<package>__<topic>` | `seed_orders_base__vat_rates_by_country` |

- **Staging**: take `<source>` from the dlt source name, which is the raw
  schema name without `raw_`. Use the raw table name for `<table>`. A model
  that unnests a JSON list takes the list's column name for `<table>`: the
  `discount_codes` list on `orders` yields
  `stg_orders_base__sample_ecommerce_discount_codes`. Put the table's name in
  front only when two tables of the source hold a list of that name.
- **Intermediate**: use a base-form verb for the model's main action:
  `clean`, `find`, `create`, `calculate`, `merge` or `join`. Follow it with
  the context, as in `find_first_orders` or `calculate_order_line_amounts`.
  A high-level model can name the object before the verb when that helps:
  `int_ecommerce_high_level__orders_join_ad_spend`. A currency conversion
  always names its entity in front and the currency after:
  `int_orders_base__orders_convert_to_eur`. A number in a file or
  subfolder name can make a required sequence clear.
- **Length**: limit model names to 51 characters. Postgres truncates at
  63, and dbt adds the 12-character `__dbt__cte__` prefix to unit-test
  inputs. Follow the pattern and choose a short, precise name that fits:
  keep the layer prefix, package and whole words, and drop words the package
  or folder already says, rather than adding abbreviations or a cut-off
  suffix. For example, `stg_orders_base__sample_ecommerce_refunds_refund_lines`
  becomes `stg_orders_base__sample_ecommerce_refund_lines`. Then keep that one
  name: do not set a yml `alias:`. An alias gives one model two names: the
  catalog, lineage and `mb check` use the model's name, while the warehouse,
  an AML `table_name` and every query use the alias, so a reader of one
  cannot find the other. `mb check` rejects longer relation names. All other
  identifiers dbt sends to the warehouse, including unit tests, columns and a
  data test's `name:`, must fit within 63 UTF-8 bytes; `mb check` rejects
  those that do not.
- **Marts**: use the plural name of the thing a row represents. When no
  package owns a mart, omit `<package>__` and use `models/marts/`, as in
  `models/marts/fct_orders.sql`.
- **Seeds**: put reference data shared by base packages at project level,
  named `seed_<topic>.csv`. Choose a concise, precise topic, such as
  `countries_in_european_union`.

A filler is a view registered in `transform/macros/staging_adapters.sql`.
It enforces its own contract with the contract model's columns and exact types,
with descriptions and `unique` and `not_null` on its primary key.
An unavailable column is a typed constant with `meta: {unfilled: "<why>"}`.
A contract column marked `meta: {optional: true}` may be left out by a filler:
`staging_contract()` fills it with a typed null and `mb check` does not report
`staging_contract.column_missing`. A filler that declares it still has to match
the contract's type.
Money is zero. A flag a model filters on is false, such as `is_cancelled_order`
and `is_test_order`: a null makes `where not is_test_order` drop every row,
and no check reports the dropped rows. Contract `not_null` tests reject null
in those flags and order lines' `is_gift_card` on real rows.
A column a mart tests as `not_null` needs a value: on `ad_spend`, `channel`
and `platform_conversions`. Every other column is null. A filler needing several raw tables reads
base staging models that each read one raw table. Intermediate models read
contracts only. Contract SQL is `{{ staging_contract() }}`; without a filler,
the contract builds an empty typed relation. Project fillers carry no template tag.
Cast money to the contract's exact `decimal(18, 4)` in the filler: Postgres
contracts do not check decimal precision or scale.

## Columns

Name columns in lowercase snake_case using business vocabulary. Avoid
abbreviations a new reader cannot understand as words. For example, spell
out `shipping_country_code` rather than shortening it to `shipping_cc`.

| Kind of column | Required form | Sample |
|---|---|---|
| primary key | `<object>_id`, stored as text | `stock_receipt_id` |
| surrogate key | `<object>_sk` | `ad_spend_sk` |
| foreign key | retain the referenced key's name | `variant_id`, rather than `item_id` |
| boolean | `is_<state>` or `has_<thing>` | `is_first_order`, `has_discount_code` |
| timestamp | `<object>_<event>_timestamp`, UTC | `stock_received_timestamp` |
| date | `<object>_<event>_date` | `stock_received_date` |
| money | decimal currency; specify VAT, then end with currency | `unit_cost_excl_vat_eur` |
| money in the currency each row was charged in | `<amount>_<vat>_local`, beside a `currency_code` column with each row's currency code | `net_sales_excl_vat_local` |
| money converted in dbt | `<amount>_<vat>_<currency>`, from a conversion model (`modeling.md`, Money in more than one currency) | `net_sales_excl_vat_eur` beside `net_sales_excl_vat_local` |
| currency code | `currency_code`, or `<role>_currency_code` when a row has more than one, in upper case | `currency_code`, `payout_currency_code` |
| exchange rate | `exchange_rate`, `decimal(18, 6)` | `exchange_rate` |
| money kept in another unit | state that unit in the name | `price_in_cents` |

### Keys

- Give each model a primary key that identifies exactly one row. Generate
  a surrogate when the source supplies no key, for example
  `{{ dbt_utils.generate_surrogate_key(["ad_spend_date", "platform", "campaign_id"]) }} as ad_spend_sk`.
- Store every id as a string. Cast it in staging, for example
  `cast(variant_id as {{ dbt.type_string() }})`, to prevent joins comparing
  text with numbers.
- Project adapters build ids and foreign ids with
  `{{ adapter_id('<source>', '<column>') }}`: source-prefixed text, null stays null.
  The sample keeps its raw string ids. Contract key tests catch collisions.
- Ad spend keeps `campaign_id` and includes `platform` in `ad_spend_sk`.
  A campaign id cannot repeat across platforms on one day: attribution joins
  campaign and day without platform, and the build fails on collisions.
  Prefix shared campaign ids in both the filler and orders' `landing_utm_campaign`.
- Carry key names unchanged through the models. References to the variants
  mart's key remain `variant_id`.

### Booleans and text

- Convert text representing yes or no to a boolean type.
- Normalize inconsistent text case. Country codes use uppercase, such as
  `SE`; statuses use lowercase, such as `fulfilled`.

### Dates and timestamps

- Retain the timestamp because it conveys more than the date alone. Add
  a separate date for daily grouping when needed.
- Express every timestamp in UTC.

### Numbers

- Represent money in decimal currency units, such as `24.95` rather than
  `2495`. If a column retains cents, declare that unit in its name
  (`price_in_cents`).
- Include `_excl_vat` or `_incl_vat` in every money column's name, followed
  by the currency suffix, such as `_eur`, or `_local` beside a
  `currency_code` column.
- Convert a currency only in a conversion model,
  `int_<package>__<entity>_convert_to_<currency>`, through the conversion
  macros (`modeling.md`, Money in more than one currency). No mart, metric
  or report divides by a rate of its own.
- An exchange rate is `decimal(18, 6)` and a converted amount
  `decimal(18, 4)`, like all money. Never use a float: its sums are inexact.
- Never round numbers in the warehouse. Rounding introduces errors into
  later sums. Apply display rounding through the semantic layer's format.
- Declare source types with dlt column hints (`pipelines.md`). Numbers
  should already be numeric when staging reads them. Use a plain `cast`
  there only for a type change, such as
  `cast(variant_id as {{ dbt.type_string() }}) as variant_id`.
- Derive dates from timestamps in UTC:
  `cast({{ utc_timestamp("created_at") }} as date) as order_created_date`.
  Do not use `cast(created_at as date)` for a `timestamptz`: the session
  time zone would let the same order fall on different dates on different
  machines.
- Restrict `try_cast` to a DuckDB project's own `transform/`, and only for
  a source that actually sends numeric text with possible parse failures.
  `try_cast(<column> as decimal(18, 4))` produces null for invalid text;
  a test catches those rows. Templates cannot use it.
  Replace it when moving that project to a different warehouse.
- Do not use `dbt.safe_cast` as a replacement for `try_cast`. It expands to
  an ordinary `cast` on both DuckDB and Postgres.

### Personal data

Mark a source column containing personal data with `meta: {pii: true}` in
the source declaration. Names, email addresses, postal addresses and phone
numbers qualify. Exclude these columns from marts unless the mart's dataset
is in a restricted domain (`restricted: true` in `access/domains.yml`)
(`docs/security/threat_model.md`).

## CTEs

Use one task per CTE, arranged in sequence so readers can trace problems
through individual steps.

| CTE kind | Responsibility |
|---|---|
| import | Read a single `ref()` or `source()`. Do not join or transform columns here. |
| logical | Complete one step of the model's work. |

- Collect every `{{ ref() }}` and `{{ source() }}` in import CTEs at the
  beginning, exposing all dependencies together.
- Apply filters in import CTEs, so readers can immediately see which rows
  the model uses, rather than discovering exclusions in later logic.
- Choose descriptive CTE names, such as `order_totals_by_order`, instead
  of `aggregated` or `cte_3`.
- Explain substantial logic in a comment immediately above its CTE.
- Extract a CTE shared by two models into an `int_` model.
- Finish with `select * from final`. The sequence is `with`, imports,
  logical steps, then the final select.
- A fact mart then orders its rows by the date the semantic layer joins to the
  date dimension: `select * from final order by order_created_date`. The
  e-commerce template writes `{{ order_by_date("order_created_date") }}`, which
  leaves the order out on BigQuery and Snowflake. Why, and what each warehouse does instead:
  `performance.md`, Storage. `dbt_rules` refuses an unordered mart whose name
  starts with a prefix in `models.date_ordered_prefixes`, `fct_` by default.
  Unset, it follows the project's fact-mart prefix in `models.prefixes.marts`,
  so a project that renamed `fct_` to `fact_` is held by `fact_`. Where no fact
  prefix can be told apart, `mb check` passes with the note
  `conventions.fact_prefix_unknown`.

```sql
with

    -- Import CTEs
    order_lines as (
        select * from {{ ref("int_orders_base__calculate_order_line_amounts") }}
    ),

    orders as (
        select *
        from {{ ref("stg_orders_base__orders") }}
        -- Test purchases must contribute to no metric.
        where not is_test_order
    ),

    -- Logical CTEs
    -- Sales reporting needs one total per order.
    order_totals_by_order as (
        select order_id, sum(net_sales_excl_vat_eur) as net_sales_excl_vat_eur
        from order_lines
        group by 1
    ),

    orders_with_line_totals as (
        select
            orders.order_id,
            orders.customer_id,
            orders.order_created_date,
            orders.is_cancelled_order,
            order_totals_by_order.net_sales_excl_vat_eur
        from orders
        left join
            order_totals_by_order on orders.order_id = order_totals_by_order.order_id
    ),

    final as (select * from orders_with_line_totals)

select *
from final
order by order_created_date
```

Use this structure for staging too: import the source, then rename and
cast its columns in a separate CTE.
Contracts use the macro described above.

```sql
with

    source as (
        select * from {{ source("sample_ecommerce", "stock_receipts") }}
    ),

    renamed as (
        select
            cast(receipt_id as {{ dbt.type_string() }}) as stock_receipt_id,
            cast(variant_id as {{ dbt.type_string() }}) as variant_id,
            cast(warehouse_id as {{ dbt.type_string() }}) as warehouse_id,
            {{ utc_timestamp("received_at") }} as stock_received_timestamp,
            cast({{ utc_timestamp("received_at") }} as date) as stock_received_date,
            units as received_units,
            unit_cost as unit_cost_excl_vat_eur,
            cast(supplier_id as {{ dbt.type_string() }}) as supplier_id,
            purchase_order_number
        from source
    ),

    final as (select * from renamed)

select *
from final
```

## Writing the SQL

- Never read the warehouse login in a model, macro or hook, such as
  `adapter.config.credentials` or `target.password`. dbt allows it, and the
  value then lands in compiled SQL and `manifest.json`.
- Include `as` when aliasing either a column or a table.
- State the join type: `inner join` or `left join`, rather than `join`
  alone. For a `right join`, consider reversing the tables to use a left
  join instead.
- Write the left table's column first in each join condition. This is the
  table receiving the joined data.
- Qualify all columns with table names when reading multiple tables. Omit
  qualification when reading just one.
- Use full names for qualification, such as `variants.variant_id`, rather
  than `v.variant_id`. If a table appears twice, choose meaningful alias
  words: `inventory_snapshots as opening_snapshots` and
  `inventory_snapshots as closing_snapshots`.
- Do the aggregation as soon as the inputs allow; then join other tables.
- Group by column positions (`group by 1, 2`) instead of names. Reconsider
  the design when grouping requires more than a few columns.
- Use `union all` as the default when appending result sets.
- Write inequality as `!=`, rather than `<>`, matching the familiar
  "not equal" operator in other languages.
- For text matching, prefer `lower(column) like '%match%'` to a
  case-dependent pattern such as `column like '%Match%'`, so differences
  in letter case cannot alter which rows match.
- Choose `where` when it can do the same job as `having`.
- Calculate date offsets and differences with cross-database macros
  (`dbt.dateadd`, `dbt.datediff`), rather than `date_column + interval`.

```sql
-- Follow the relationships using full names and explicit join types.
select
    order_lines.order_line_id,
    variants.variant_id,
    products.product_category
from order_lines
left join variants on order_lines.variant_id = variants.variant_id
left join products on variants.product_id = products.product_id

-- Avoid abbreviated aliases, implicit alias syntax and unspecified join types.
select lines.order_line_id, v.variant_id, p.product_category
from order_lines lines
join variants v on v.variant_id = lines.variant_id
join products p on p.product_id = v.product_id
```

### Comments

- Introduce a single-line comment with `--`; enclose a multiline comment
  in `/* */`.
- Explain the business reason above the logical CTE to which it applies.
- Break long column lists into related groups with comments.

## Portable SQL

The end-to-end test runs every template on `duckdb` and `postgres`. Use
SQL both support. Project models may use their warehouse's dialect;
portable choices reduce the work of a later warehouse change.

Choose a dbt cross-database macro when one exists. Use `dbt_utils` as the
next option:

| Task | Expression |
|---|---|
| month containing a stock receipt | `{{ dbt.date_trunc("month", "stock_received_date") }}` |
| date a week after receipt | `{{ dbt.dateadd("day", 7, "stock_received_date") }}` |
| hours between ordering and fulfillment | `{{ dbt.datediff("order_created_timestamp", "fulfillment_created_timestamp", "hour") }}` |
| month-end for a receipt | `{{ dbt.last_day("stock_received_date", "month") }}` |
| portable string type | `{{ dbt.type_string() }}` |
| continuous daily date series without compile-time queries | `{{ date_spine_without_queries("day", "start_date", "end_date") }}` |
| timestamp in UTC | `{{ utc_timestamp("received_at") }}` |
| every or any row satisfies an expression | `{{ bool_and_of("is_delivered") }}` or `{{ bool_or_of("is_failed") }}` |
| floating point type | `{{ double_type() }}` |
| decimal currency type | `{{ amount_type() }}` |
| decimal exchange rate type | `{{ exchange_rate_type() }}` |
| date range window including today | `{{ days_range("calendar_date", 27) }}` |
| date range window ending yesterday | `{{ days_range("calendar_date", 28, end_days=1) }}` |
| generated row key | `{{ dbt_utils.generate_surrogate_key([...]) }}` |

Keep DuckDB-specific functions out of `templates/`. Common traps include
`try_cast`, `qualify`, `select * exclude (...)`, `strftime` and `list_`
functions. Replace `qualify` with two CTEs: calculate the window result in
one, then filter it in the next. There is no static rule for these
functions on DuckDB and Postgres. `mb check --e2e` detects them by building
`examples/ecommerce`, including installed templates, on both warehouses. A
DuckDB-only function will fail the Postgres build.

Write `at time zone`, `bool_and`, `bool_or` and `double precision` through
the template macros above. They dispatch to the adapter and keep the
existing forms on DuckDB and Postgres. The optional `indent` on
`days_range` keeps the compiled layout of existing models. Mart contracts
use type anchors in `marts.yml`. BigQuery timestamps are `datetime`,
because staging makes UTC values without a time zone. BigQuery and
Snowflake remain in early access until their real-account end-to-end runs
pass.

### Dialects

`dbt_dialect` compiles a project's models and tests with its warehouse
adapter. It checks the compiled SQL with sqlglot and the vendor's function
list. It refuses unsupported functions, unsupported syntax and semantic
table names outside `marts.<model_name>`. A refusal names the file and a
portable macro when one exists. The check covers the early access BigQuery
and Snowflake warehouses. DuckDB and Postgres keep their existing checks.

Write `table_name: 'marts.<model_name>'` in semantic models. The catalog
still reads the old `'"marts"."<model_name>"'` spelling for existing
projects, but `dbt_dialect` refuses it for the early access warehouses. Change
the spelling before switching warehouse, and keep the model name unchanged.

SQLFluff lints the SQL dbt compiled, with SQLFluff's raw templater, and
findings name the source file with compiled SQL line numbers. DuckDB and
Postgres projects compile on DuckDB and keep their full rule configuration.
For the early access warehouses, dbt compiles offline with the warehouse's
adapter, a stand-in profile, no introspection and no relation cache. There
layout (`LT*`), capitalization (`CP*`) and Jinja spacing (`JJ01`) are
disabled, because they describe source files. All six configured aliasing,
ambiguity, comparison and qualification rules still run.

A lint run has one end: the check deadline less 60 seconds or half the
deadline, if that is smaller, counted from when the run starts (1,740
seconds by default, from `MB_CHECK_DEADLINE_SECONDS`). The check runner
started its own deadline before the lint run, so the run's end comes first
and the lint module ends its dbt child before the runner gives up. Every
child, including dependency installation and compilation, gets the time left
to that end. A child that would start with no time left does not start. On
the early access warehouses, BigQuery and Snowflake, each child is also bounded
at 60 seconds, because an offline compile that reaches for a warehouse must
fail fast. A DuckDB child has no bound of its own. `--timeout-seconds` on
the lint module replaces the per-child bound on any dialect. A child that
runs out of time is ended with its process group and refused with
`dbt_child_timeout`, the child name and the bound that applied to it in
seconds. The lint module accepts `--json`. The dialect module bounds each
dbt child at the same 60 seconds, and its `--timeout-seconds` replaces that
bound too.

Known limit: `dbt_catalog` and `dbt_project_evaluator` still build on
DuckDB. A project's model using a warehouse-only function fails those
builds. Turn off those two check names with `checks.off` in `stack.yml`
when needed.

## Tests

- Test each mart primary key with both `unique` and `not_null`. This
  applies equally to base and high-level packages.
- List every mart column and its type in yml, with an enforced contract.
  If the materialization cannot enforce contracts, `mb check` instead
  compares the yml with `catalog.json` types. dbt-duckdb enforces a
  contract on a DuckLake mart as on any table.
- Supply at least one dbt unit test for the logic of every `int_`, `fct_`
  and `dim_` model. Give input and expected output rows, covering the edge
  cases stated in its description. A model doing only selection and
  renaming uses the `no_logic` tag instead. `mb check` rejects a model
  lacking both a unit test and that tag.

For example, declare a receipt mart's contract and key tests in yml:

```yaml
models:
  - name: fct_inventory_base__stock_receipts
    description: |
      ### Description
      One row per stock receipt, recording units delivered to a warehouse.
    config:
      contract:
        enforced: true
    columns:
      - name: stock_receipt_id
        data_type: string
        description: Identifies a single delivery of stock into a warehouse.
        data_tests:
          - unique
          - not_null
      - name: unit_cost_excl_vat_eur
        data_type: decimal(18, 4)
        description: The cost of one received unit, excluding VAT, in EUR.
```

Put unit tests alongside the model definitions in the layer's yml:

```yaml
unit_tests:
  - name: order_line_net_sales_use_each_lines_vat_rate
    description: Remove the discount before removing VAT at each line's rate.
    model: int_orders_base__calculate_order_line_amounts
    given:
      - input: ref('stg_orders_base__order_lines')
        rows:
          - {order_line_id: oli_00000041, quantity: 2, unit_price_incl_vat_eur: 100.00, discount_incl_vat_eur: 25.00, vat_rate: 0.25}
          - {order_line_id: oli_00000042, quantity: 3, unit_price_incl_vat_eur: 80.00, discount_incl_vat_eur: 36.00, vat_rate: 0.20}
    expect:
      rows:
        - {order_line_id: oli_00000041, net_sales_excl_vat_eur: 140.00}
        - {order_line_id: oli_00000042, net_sales_excl_vat_eur: 170.00}
```

dbt refuses a unit test of a model whose SQL calls `is_incremental()` unless the
test says which run it means. Set `is_incremental: false` in the test you have.
Such a model builds something else on every later run, so add a second test that
sets it to `true` and says what the stored table holds:

```yaml
unit_tests:
  - name: a_late_line_brings_its_whole_day_back
    description: A later run builds each day a new line belongs to, and no other.
    model: fct_orders_base__customer_days
    overrides:
      macros: {is_incremental: true}
    given:
      - input: this
        format: sql
        rows: select timestamp '2026-10-02 01:00:00' as last_loaded_timestamp
      - input: ref('int_orders_base__order_lines')
        rows:
          - {order_date: 2026-10-01, customer_id: cus_1, net_sales_eur: 5.00, loaded_timestamp: 2026-10-02 01:00:00}
          - {order_date: 2026-10-01, customer_id: cus_1, net_sales_eur: 2.00, loaded_timestamp: 2026-10-03 01:00:00}
          - {order_date: 2026-09-30, customer_id: cus_1, net_sales_eur: 9.00, loaded_timestamp: 2026-10-01 01:00:00}
    expect:
      rows:
        - {order_date: 2026-10-01, customer_id: cus_1, net_sales_eur: 7.00}
```

- `expect` is what the run writes, not the table after it.
- Give `this` with `format: sql`. With plain rows dbt reads the column types
  from the model's table, so the test fails wherever the table is not built yet.

Mark a selection-and-renaming model like this:

```yaml
models:
  - name: dim_products_base__products
    config:
      tags: ["no_logic"]
```

## Documentation

Write model and column descriptions in the dbt YAML beside the SQL. dbt
includes them in its manifest, and publishing the warehouse catalog makes
them available to eligible readers in Metrics Book. Update the YAML when a
change to the SQL changes what a row means, what is covered or how a value
is calculated.

For a new model, start with the template below for its layer. Read the
model's SQL and upstream models before writing. Check which rows exist,
which report dates the model uses, what a missing value means and which
keys can be used without multiplying rows. Give the model description the
context a reader needs to choose it. Put the meaning of each field, its
units and any relevant null or status values in that field's description.

An analyst tracing an order can follow the staging contract, the order
line transformation and the order line mart. Each description answers a
different question: what the source supplied, how the amounts were
calculated and which amounts are appropriate to report.

### SQL in the catalog

The SQL tab opens on the dbt source. Choose **Compiled SQL** to inspect the
SQL dbt produced for the published model. In a private project, set
`publish_model_sql: true` in `stack.yml` to publish source. To publish a
reviewed compilation, also set `publish_compiled_model_sql: true` and mark
the model with `meta.publish_compiled_sql: true`. Compilations that cannot
be matched to the source and its declared relations stay unavailable.
The CLI equivalents are `mb model sql NAME` and `mb model sql NAME --compiled`.

A singular test's SQL is published under the same settings, in the model's
Tests tab: its dbt code with `publish_model_sql`, and its compiled SQL when
the test's config also sets `meta: {publish_compiled_sql: true}`. Write what
the test checks at the top of its file as a Jinja comment, which the
catalog shows as its description when `publish_model_sql` is on (with it off,
put the description in the test's yml):

```sql
{# Every column the model's yml declares exists in the model. #}
select ...
```

A generic test's description is `description:` on the test in its yml. A
description is shown to everyone who sees the test, so it holds no data
values. A test that calls `config()` in its file publishes no SQL.
`mb model tests NAME --sql` prints the published SQL.

### Row previews in the catalog

A project can opt in to a preview in `stack.yml`. List the reviewed fields
by dbt model name. Review the actual values before adding a field, including
rare and historical cases. Choose fields safe for everyone who can query all
the datasets behind that model. Leave personal data and free-form text out.

```yaml
model_previews:
  fct_orders_base__orders: [order_created_date, sales_channel, financial_status]
```

To preview every dbt model, set `publish_model_previews: true`. Each model then
shows the first 12 fields its YAML declares. A hidden or private field, and one
whose policy tag denies it or does not fit it, is left out. Masked tags apply to
each reader as they do in a query, so tag personal data before you turn it on:
a field without a tag shows its real values. `model_previews` still chooses the
fields of a model it lists.

A model gets a preview when the catalog can prove what its SQL reads. The
compiled SQL may come from macros, but it may read only the sources, seeds and
models the model depends on, and every model above it must pass the same check.
It may not use a function or macro defined in the warehouse, a `sql_header`, or
a hook other than a grant or the shipped profiling one. Rows written beside the query, by `run_query` or by
another model's hook, are not checked: never write into a model that way.
A reader needs every dataset behind all of them. A model that no dataset uses
has no preview, because no dataset decides who may read it.

For a raw dlt table, use the physical schema and table name. The columns must
exist in the dlt schema and be documented by a dbt source. Private fields and
nested values are ineligible. Every dataset consuming the table must allow
unscoped access before the catalog can publish a sample.

```yaml
raw_previews:
  raw_shop.orders: [created_at, sales_channel, financial_status]
```

The catalog captures up to 50 rows from an eligible relation. The preview
shows values as text to preserve exact decimals and dates. A missing value
remains null. The preview is unavailable until the catalog publishes a fresh
capture from the current warehouse generation. A model with unresolved data
sources or row permissions may offer documentation and lineage only.

### Column profiles in the catalog

Open **Columns** to see the latest successful profile and when it was measured.
An authorized signed-in user can choose **Profile** to request a measurement.
Null, non-null and distinct counts describe the measured rows. The screen
identifies sampled results. The previous successful measurement stays visible
while a new request runs.

To schedule a model with reviewed preview fields, set its dbt metadata:

```yaml
config:
  meta:
    metrics_book:
      profile_every_hours: 24
      profile_on_publish: true
```

The interval accepts whole hours from 1 to 720. From the CLI, use
`mb model profile NAME` to read the result and add `--request` to refresh it.

### Writing descriptions for their readers

1. **Describe meaning and purpose so the text survives a refactor.** Keep
   implementation details in the SQL; business meaning changes less often.
   - Avoid: "Groups stock_receipts by variant_id and warehouse_id."
   - Use: "Stock delivered for each variant at each warehouse. Consult the
     SQL for the precise calculation."
2. **Use the business's vocabulary.** The catalog and agent answers show
   this text to business users. Terms such as join, coalesce and CTE do
   not belong in it.
   - Avoid: "Uses a left join to get product_category from products."
   - Use: "Each item ordered, with its product category for sales analysis."
3. **Help analysts choose and use the data.** Prioritize the grain,
   caveats and when this model should not be used.

### Mart template (`fct_`, `dim_`)

Make mart descriptions self-contained: readers cannot consult upstream
descriptions.

```
### Description
[Use 2 to 3 plain sentences. Begin with the grain, "One row per X". Explain
what the table contains and its main business use. Mention history only
when it affects use, such as the date from which store orders are covered.]

### Business purpose and context
- **Primary domain**: [the business area, for example Inventory or Sales]
- **Key stakeholders**: [name the users and their tasks, for example buying for replenishment and finance for stock valuation]
- **Business need addressed**: [state the questions this table answers in 1 to 2 sentences]

### Data overview
- **Data grain**: [identify what one row represents]
- **Coverage and scope**: [describe countries, channels, dates, inclusions and exclusions in everyday words]

### Key business rules
- **Rules and calculations**: [explain the main amount calculations and status decisions]
- **Edge cases**: [identify nulls, missing periods, sparsely populated fields and relationships that multiply rows]

### Usage
- **Primary use cases**: [say which analyses this enables]
- **Join to**: [give the main keys and the marts they reference]
- **Caveats**: [state time limits, exclusions and unexpected behavior]
```

- **Open with the grain.** Use "One row per X" to help readers avoid
  multiplying rows when they join.
- **Explain the result even for a pass-through mart.** If an intermediate
  model supplies the result, describe that result here too.
  - Avoid: "Reads int_orders_base__find_first_orders."
  - Use: "Reads int_orders_base__find_first_orders, which identifies each
    customer's earliest order for comparing new and returning customers."
- **Identify actual stakeholders.** Say finance, buying or marketing
  rather than an unnamed group of users.
- **List edge cases individually.** Call out each null, gap and sparse
  field instead of using a general warning.
- **Retain the template's five sections.** Use one short sentence when
  a section has little to say.

For an order line mart, the description could be:

```
### Description
One row per order line, covering items bought through the online and store
channels, with amounts used to measure sales and profit.

### Business purpose and context
- **Primary domain**: Sales
- **Key stakeholders**: Commercial teams monitor sales and discounts; finance calculates gross profit; buying compares categories
- **Business need addressed**: Consistent item-level sales, discounts and goods costs for all sales metrics

### Data overview
- **Data grain**: One item line within an order
- **Coverage and scope**: All available history for Denmark, Sweden, Germany and the Netherlands, across web, app, marketplace and store; excludes test purchases

### Key business rules
- **Rules and calculations**: Net sales removes sale-price reductions and discounts, then VAT at the individual line's rate; goods costs use the unit cost when the order was placed
- **Edge cases**: Cancelled orders are retained with is_cancelled_order for cancellation rates, while sales metrics exclude them; order-wide discounts have already been allocated to lines

### Usage
- **Primary use cases**: Daily sales, discounts and margins split by product, channel or country
- **Join to**: customer_id references dim_customers_base__customers; variant_id references dim_products_base__variants
- **Caveats**: EUR amounts retain their full precision; later refunds are recorded separately
```

Check the description before publishing:

- Supply all context here; an upstream description cannot fill gaps.
- Explain business concepts; leave SQL operations and changing details
  such as exact filter values and thresholds in SQL.
- Use at most 6 to 8 sentences across all sections.
  Describe the table as a whole rather than listing its columns.

### Transformation template (`stg_`, `int_`)

Write these for analysts and engineers. They may rely on upstream
descriptions, but must explain the step's inputs, result and position,
along with the business rules and special cases handled here.

```
### Description
[In 2 to 3 plain sentences, explain the input, output and place in the
pipeline for an analyst who has not read the SQL.]

### Transformation purpose
- **Pipeline layer**: [Raw to clean, Standardisation, Business rules, Enrichment]
- **Transformation objectives**: [identify the problems solved: cleaning, duplicates, type conversion, combining sources or business calculations]
- **Pipeline position**: [upstream], then this model, then [downstream]

### Key business logic
- **Main transformations**: [describe the work in ordinary language without CTE names]
- **Business rules implemented**: [state exclusions, status mappings, allocation rules or other decisions]
- **Edge cases**: [explain null handling, country differences and unusual historical data]

### Context
- **Key stakeholders**: [identify the downstream marts or teams]
- **Historical context**: [include only history a new analyst needs to understand the model; otherwise omit it]
```

- **Use ordinary language.** Leave out SQL and CTE names.
- **Always state the pipeline position.** Identify upstream sources and
  the principal downstream models.
- **Record every assumption and exception.** These steps hold the
  business logic, so their edge cases need particular care.
- **Include history only when it helps understanding.** Omit filler.

For a staging model:

```
### Description
Stock receipts from sample_ecommerce, with one row for each delivery into
a warehouse and columns named for the business. This prepares receipt data
before business calculations begin.

### Transformation purpose
- **Pipeline layer**: Raw to clean
- **Transformation objectives**: Readable column names, text ids and explicit VAT and currency on the unit cost
- **Pipeline position**: raw_sample_ecommerce.stock_receipts, then this model, then fct_inventory_base__stock_receipts

### Key business logic
- **Main transformations**: Rename source fields and express receipt times in UTC
- **Business rules implemented**: No receipt rows are excluded
- **Edge cases**: A receipt records stock arriving, rather than a measurement of the stock already held

### Context
- **Key stakeholders**: Inventory reporting models
```

For an intermediate model:

```
### Description
One row per order line with sales and discount amounts excluding VAT,
using the VAT rate recorded on that line. Supplies calculated line amounts
to the order line mart from staged order lines.

### Transformation purpose
- **Pipeline layer**: Business rules
- **Transformation objectives**: Convert VAT-inclusive source prices into the VAT-exclusive amounts used by sales metrics
- **Pipeline position**: stg_orders_base__order_lines, then this model, then fct_orders_base__order_lines

### Key business logic
- **Main transformations**: Calculate gross sales from list prices, combine markdowns and code discounts, and subtract discounts for net sales, removing VAT from each amount
- **Business rules implemented**: Use each line's recorded VAT rate, determined by the destination country
- **Edge cases**: Include both discounts when a sale-priced item also has a discount code

### Context
- **Key stakeholders**: Sales and profit marts and the metrics they supply
```

### Column descriptions

Write for analyst hover cards and business tooltips, aiming for fewer than
200 characters. Someone new to data work should understand the wording
without help.

Answer the questions relevant to the column. A surrogate key may need one
sentence; a status may need three.

1. **Definition**: explain the value in ordinary words.
2. **Calculation**: briefly explain its origin or calculation.
3. **Values**: enumerate every status or category and explain each.
4. **Null**: distinguish a missing value from an event still to happen.
5. **Quality**: mention sparsity, join limitations or known data quirks.

| Field | Example description |
|---|---|
| `stock_receipt_id` | Identifies one delivery of stock into a warehouse. |
| `variant_id` | Identifies the size-and-colour variant; use it to join dim_products_base__variants. |
| `is_cancelled_order` | True for an order cancelled before shipment; false for an order that proceeded, including one later returned. |
| `is_first_order` | Marks the customer's earliest order as true; later orders are false, allowing new and returning customers to be compared. |
| `fulfillment_delivered_timestamp` | UTC time when the carrier delivered the parcel; null while delivery has not happened. |
| `fulfillment_status` | Shipping progress: 'fulfilled' means all lines shipped, 'partial' means some shipped, and 'unfulfilled' means none shipped yet or the order was cancelled. |
| `net_sales_excl_vat_eur` | EUR paid for a line after sale prices and discounts, excluding VAT: divide the price paid by one plus that line's VAT rate. |
| `transaction_fee_excl_vat_eur` | Order payment-processing cost excluding VAT, in EUR; cash purchases in stores have zero cost. |
| `landing_utm_campaign` | Campaign that brought the visit; unpaid visits have null, so most rows are empty; only populated values can join to ad spend. |

- For a boolean, explain false as well as true.
- For any nullable field, explain null.
- For a status or category, enumerate all values and their meanings.
- For a money field, state the calculation and currency.
- When a sparse field is empty in more than 10% of rows, say how often.

Review what the reader learns:

- Define null and all statuses so readers need not guess.
- `variant_id`: "The variant ID" adds no meaning beyond the name.
- Explain values in words, without SQL expressions or empty phrases such
  as "Details for this field".

### When to write it

- Document a new model before opening its pull request.
- When a model's meaning changes, revise its description and affected
  column descriptions within the same pull request.
- Describe each new column as part of adding it.

Read the SQL first and establish what one row represents. Use the layer's
template for the model description. Then describe columns in this order:
primary key and other grain columns; foreign keys and their join targets;
statuses and all values; booleans including false and null; money and
measures with calculation and currency; nullable fields; sparse fields.

| Model layer | Description format | Information to emphasize |
|---|---|---|
| staging | transformation | source system, cleaning and deduplication, row identity |
| intermediate | transformation | purpose of this step and position in the pipeline; not intended for direct queries |
| mart | mart | self-contained grain, stakeholders, business rules, uses and limitations |
| snapshot | mart | entity history, change tracking and null `dbt_valid_to` identifying the current version |
| seed | one brief description | reference data's contents, origin and frequency of change |

## Running dbt

Models, hooks and macros are reviewed code with access to the profile's
credential through the adapter's config. Never read, print, log, serialize
or send credentials through Jinja or adapter configuration. Environment
references in a profile do not isolate credentials from dbt code.

Supply a selector on every dbt run. Build the part affected by the change
rather than the entire project:

| Selection | Effect |
|---|---|
| `--select "fct_inventory_base__stock_receipts"` | build only this model |
| `--select "+fct_inventory_base__stock_receipts"` | build this model and its upstream dependencies |
| `--select "fct_inventory_base__stock_receipts+"` | build this model and its downstream dependants |
| `--select "state:modified+"` | build changed models and their downstream dependants for tier 2 |
| `--select "result:error+"` | rebuild the previous run's failures and their downstream dependants |
| `--select "tag:no_logic"` | select models with this tag |

- Inspect the selection before building, for example
  `dbt list --select "fct_inventory_base__stock_receipts+" --output name`.
- Use `--full-refresh` only at a person's request.
- Invoke dbt with `uv run`. For the template,
  `scripts/dev_build.sh --warehouse duckdb "<selector>"` runs the complete
  sample-data loop.

## Proving an incremental model

A first build always looks right. Prove a later run before you merge a model
that became `incremental`, or that is and whose SQL, `unique_key` or strategy
changed:

1. Give it the unit test above, if its SQL calls `is_incremental()`.
2. Run `mb check`. It compiles the SQL of a first build and of a later run, and
   judges both against the policy tags.
3. Build it twice on the local stack, with data in its sources:
   `mb dev run chain --wait`, then the same again. Between the two, let the
   source bring new rows, a late row and a changed one. Two runs over the same
   rows prove only that nothing breaks.
4. Ask the local stack for its totals by day, with `mb query` or on its page,
   as a test person who lacks the tags' roles. Change nobody's roles for this.
   Right rows in a column that a run has locked still show nobody a number.
5. Build it from nothing on the local stack, never on a deployment: set
   `materialized` to `table`, run the chain, ask again and set it back. Every
   answer is the same. A difference is a row the later run missed, one an older
   version of the SQL built, or one the source no longer has.

Until step 5 agrees, the model stays a `table`.

## Checks

| Concern | Enforcement | Command |
|---|---|---|
| layout | `shandy-sqlfmt==0.32.0`, lowercase and 88-character lines; root `pyproject.toml` config | `mb fmt` applies formatting; `mb check` verifies it |
| SQL conventions | `sqlfluff==4.4.0`, using the warehouse dialect and root `.sqlfluff`; rules cover aliases, ambiguous joins, qualified references and `!=`, leaving layout to sqlfmt | `mb check` |
| names, layers, documentation and test coverage | `dbt-project-evaluator` 1.4.1, the last evaluator release supporting dbt-core 1.x | `mb check` |
| package directories | our manifest check matches `models/<package>/<layer>/` to the model's layer prefix and package name | `mb check` |
| column naming | our `catalog.json` check | `mb check` |
| unit-test coverage or `no_logic` | our check | `mb check` |
| contracts | dbt enforcement, with our `catalog.json` check where needed | `mb check` |
| warehouse dialect for BigQuery and Snowflake | `dbt_dialect` compiles with the adapter and checks functions, syntax and semantic table names with sqlglot and the vendor's function list | `mb check` |
| DuckDB-specific template functions | build `examples/ecommerce` using both `duckdb` and `postgres` | `mb check --e2e` |

Exclude the evaluator's `fct_model_directories` model and its test from the
build. That rule expects staging at `models/staging/<source>/`. Our package
layout check enforces `models/<package>/<layer>/` instead.

## Excusing one model from one evaluator rule

`seeds/dbt_project_evaluator_exceptions.csv` is the one seed outside the base
packages. `mb init` writes it with a header only
(`fct_name,column_name,id_to_exclude,comment,template`), and the project's
`dbt_project.yml` disables the package's empty copy
(`seeds: dbt_project_evaluator: dbt_project_evaluator_exceptions: +enabled: false`).
`mb templates install` refuses a project that does not.

Add a row when one model must break one rule, for a reason a reader can check:

- One model and one rule per row: `fct_name` is the evaluator's rule model, for
  example `fct_model_fanout`, and `id_to_exclude` is the model it excuses.
- Write the reason in `comment`. A row without one is a bug.
- Leave `template` empty. A row labelled `<template>@<version>` belongs to that
  template, which replaces it on upgrade and removes it on removal.
- Never raise a threshold, filter a rule out of the build or disable a rule to
  pass. Excuse the one model, in this file.

Decision: evaluator exceptions (`docs/decisions/evaluator_exceptions.md` in the Metrics Book core repository).
