# templates/ecommerce/transform

The e-commerce template's dbt files: `models/`, `tests/` and `macros/`. It is
not a dbt project: `mb templates install ecommerce` copies them into the
project's own, under `transform/{models,tests,macros}/templates/ecommerce/`, where
they are models like any other. The exception is the helper
`project_macros/adapter_id.sql`, installed at `transform/macros/adapter_id.sql`.
While installed, it is written and hash-tracked like a template file. It stays
when the fills file holds the project's own fills or text. The project's
`dbt_project.yml`, layer schemas and stack macros come from `mb init`, so the
template brings none of them.

What each file carries, so it survives the copy: the dbt tag `template:ecommerce`
on every model, source, test and unit test, and its layer's materialization. A
yml file starts with the `anchors:` block of its layer, which each model merges
with `config: *layer` (or `<<: *layer` inside a `config:` that has more). A
column with tests has `tags:`, which dbt gives its tests; a test on a whole model
or table has `config: {tags: [...]}`; a singular test has `config(tags=[...])`.
The hub packages the models call are in `template.yml`, not here.

Martin's dbt standards in brief. In full: `docs/standards/sql.md` (how to
write a model) and `docs/standards/modeling.md` (which model to build). The
models, their grains and their columns are designed in
`docs/design/ecommerce_marts.md`; build what it says.

## Packages

Packages are grouped under `models/base_packages/` and
`models/high_level_packages/`, one per topic, each with
`staging/`, `intermediate/` and `marts/` and one yml file per folder.

- Base packages, `<topic>_base`: `orders_base`, `products_base`,
  `customers_base`, `marketing_base`, `web_analytics_base`,
  `inventory_base`, `service_base`, `stores_base`, `planning_base`,
  `conversion_rates_base`. Only
  their source staging models read sources. Contract models read fillers,
  never `source()`, and intermediate models read contracts only.
- Contract models live in `models/base_packages/<package>/staging/`; the sample's fillers and
  sources live in `sample_models/` and install beside the contracts.
- The sample's source declarations live in `sample_models/sources/`.
  Project sources are declared once in `models/sources/<source>/sources.yml`,
  outside any package, because one source feeds several base packages.
- The high-level package, `ecommerce_high_level`, reads only base packages'
  marts, for logic that needs more than one of them.
- Logic goes as far upstream as it can.

## Names

| Layer | Pattern | Example |
|---|---|---|
| staging contract | `stg_<package>__<entity>` | `stg_orders_base__orders` |
| source staging or filler | `stg_<package>__<source>_<table>` (entity for a filler) | `stg_orders_base__sample_ecommerce_orders` |
| intermediate | `int_<package>__<verb>_<context>` | `int_orders_base__calculate_order_line_amounts` |
| fact | `fct_<package>__<objects>` | `fct_orders_base__order_lines` |
| dimension | `dim_<package>__<objects>` | `dim_customers_base__customers` |
| seed | `seed_<package>__<topic>` | |

snake_case, lowercase, plural objects, `__` after the package and nowhere
else. The intermediate verb is a base form: clean, find, create, calculate,
merge, join, and convert for a currency conversion
(`int_orders_base__orders_convert_to_eur`).

Columns: primary key `<object>_id` as a string, surrogate keys `_sk`,
booleans `is_` or `has_`, `<object>_<event>_timestamp` in UTC and
`<object>_<event>_date`, money in decimal currency with VAT named and the
currency last (`net_sales_excl_vat_eur`), never rounded.

## Currency

Money is converted once, in dbt, never in the semantic layer or a report
(`docs/standards/modeling.md`, Money in more than one currency).
`conversion_rates_base` holds the rates: `dim_conversion_rates_base__exchange_rates`
has one rate per day and currency, each day the last rate published on or
before it. `macros/currency_conversion/` holds the four macros that convert
with it, each called from one `int_<package>__<entity>_convert_to_<currency>`
model per money entity, and the currencies they accept
(`accepted_currencies.sql`, the dbt var `accepted_currencies`).

The sample shop sells in EUR only, so no template model converts anything
and every amount ends in `_eur`. The package, the macros and their tests
build anyway, on the sample's daily rates, ready for a project whose money
comes in more than one currency.

## SQL

- Import CTEs first, one per `ref` or `source`, with filters there; then
  logical CTEs, one unit of work each; then `select * from final`. A fact
  mart ends `select * from final {{ order_by_date("<date>") }}`, with the
  date its dataset joins to the date dimension (`performance.md`, Storage).
  On duckdb the macro adds nothing: the model's `sorted_by` in `marts.yml`
  names the same date and sets the order.
- `as` on every alias; `inner join` and `left join`, never a bare `join`;
  the left table first in join conditions; full table names as prefixes,
  no initialisms.
- `!=`, `union all`, `where` over `having`, `group by 1, 2`; aggregate
  before joining.
- Filter on the bare column (`order_created_date >= ...`), never a function
  or cast of it, so DuckDB can skip row groups (`performance.md`, Builds).
- Only what DuckDB and Postgres both run: dbt's cross-database macros for
  dates and types, no `try_cast`, no `qualify`, no `select * exclude`.
  `mb check --e2e` builds the template on both and fails on the rest.
- Types come from dlt's column hints, so staging gets numbers as numbers
  and uses a plain `cast` only to change a type.
- sqlfmt at 88 characters formats it; sqlfluff checks the rest.

## Tests and docs

- Every mart's primary key: `unique` and `not_null`. Every mart declares
  every column and its type as an enforced contract.
- Every `int_`, `fct_` and `dim_` model has at least one dbt unit test of
  its logic, edge cases included, or the tag `no_logic` if it only selects
  and renames.
- Mart descriptions follow the mart template: Description, Business
  purpose and context, Data overview, Key business rules, Usage. Grain
  first ("One row per order line"), in business words, standalone.
  `stg_` and `int_` models follow the transformation template.
- Every column has a description: booleans say what false means, nullable
  columns what null means, statuses list every value.

## Check

From the repository root, always with a selector:

```bash
templates/ecommerce/transform/scripts/dev_build.sh --warehouse duckdb "path:models/templates/ecommerce/base_packages/orders_base"
templates/ecommerce/transform/scripts/dev_build.sh --warehouse postgres "path:models/templates/ecommerce/base_packages/orders_base"
uv run sqlfmt --check templates/ecommerce/transform/models
```

`dev_build.sh` makes a throwaway project with `mb init`, installs this template
into it with `mb templates install`, generates sample data at scale 0.1 with a
fixed end date, builds the selection with its tests and unit tests, and cleans
up after itself. Run it on both warehouses before calling a model done.
`mb check --all` in `examples/ecommerce/` lints and rule-checks the same files
there, where they are installed.
