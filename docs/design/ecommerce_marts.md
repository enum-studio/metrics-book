# The e-commerce template's marts

`docs/design/ecommerce_template.md` adds to this design: new columns, two
base packages and three high-level marts for the template's semantic layer.
Where it adds, it is right; the models below are what Phase 2 built.

This is the design the template's dbt packages implement: every package, every
model with its grain, columns, tests and unit-test cases, the terms each mart
carries, which mart columns compute each of the template's 58 metrics, and the
reconciliation the end-to-end test runs. A package issue builds what is here
and decides nothing; if a model here is wrong or unclear, it stops and says so.

It builds on the raw contract (`docs/design/sample_data.md`), the standards
(`docs/standards/sql.md`, `modeling.md`, `naming.md`) and the metric list in
the spec (`docs/specs/2026-10-25-open-data-stack.md`, The e-commerce template's
metrics). The dbt project around it (schemas, materialisations, macros, the dev
harness) is `templates/ecommerce/transform/`, whose models, tests and macros
`mb templates install` copies into a project's own dbt project; the project's
`dbt_project.yml` and layer macros come from `mb init`.

## Decisions taken here

The standards leave these to the design. Each holds for every model below.

1. **Sales count sold items.** A sold item is a unit on a line that is not a
   gift card, of an order that was not cancelled (`is_sold_item`). Every sales,
   profit and return metric sums lines where `is_sold_item`. Gift cards are a
   way to pay later, not a sale, so they are in no sales metric.
2. **Net sales is gross sales less discounts less refunds.** Each line carries
   its gross sales, discounts and net sales before refunds, as
   `docs/standards/sql.md` defines `net_sales_excl_vat_eur`, plus the money
   refunded for it. `total_net_sales_excl_vat` subtracts the refunds. A refund
   counts against the order it belongs to, whenever it is paid. Shipping is in
   no sales metric, so shipping refunds are not subtracted; the orders mart
   carries both for anyone who needs them.
3. **Fulfillments belong to `orders_base`.** A parcel is part of an order's
   life, like its refunds and returns, and time to ship needs the order's
   time. `service_base` holds the customer service cases.
4. **Profit is high-level.** Cost of goods needs the unit cost from the stock
   counts (`inventory_base`) at the time of each order line (`orders_base`), so
   cost of goods, expected returns and contribution live in
   `ecommerce_high_level`.
5. **The expected return rate is per product category, shipping country and
   month**: the share of net sales returned over the sold items of the 12 months
   ending two months before the order's month, so recent returns have had time
   to come in. The first two months of the history have no such past, and use
   the rate of the history's first 12 months instead. A category, country and
   month with no sold items in that window has no rate, so its lines expect
   no returns and keep no cost of goods in contribution. On sample data only
   unsold lines (cancelled, gift cards) have none, and every metric counts sold
   lines; a store's own data can sell into a new category or country, so a
   project whose data needs a fallback (the category's rate across countries,
   or the store's) adds it to its copy of the model.
6. **Order costs are shipping out, packaging and payment fees.** The sample
   source records no cost for handling returns, so return handling has no
   rows. A project with that cost adds it as another `order_cost_type`.
7. **Active customers are counted at month ends.** "Recent customer" depends
   on the end of the period, so it is a flag per customer and month.
8. **Channel is null for store and marketplace orders.** They do not come from
   a visit to the web shop. Web and app orders map their landing `utm_medium`
   to a channel the way `docs/design/sample_data.md` says, through the macro
   `channel_from_utm_medium`, which ad spend uses too.
9. **An ad order is an order whose visit came from a paid search or paid social
   ad**, by its landing UTM. The sample source has no conversions claimed by the
   ad platforms.
10. **Delivery is judged per order.** An order is delivered when every parcel
    is, and on time when every parcel arrived on or before its promised date.
11. **Out of stock is per variant and warehouse**, so a variant sold out online
    counts even while the stores have some. **Dead stock is per product**: stock
    of a product with no unit sold and none received in the 91 days up to and
    including the day.
12. **Stock is a daily grid, so no sold unit drops out.** The counts are weekly
    and start only when a variant is first counted, so a grain of counts loses
    the units sold before a variant's first Monday: 106 of the 16,130 sold units
    in the sample. The grid has one row per variant, warehouse and day, from the
    first day the variant sold, was received or was counted in that warehouse to
    the last day of `dim_ecommerce_high_level__dates`. A day carries the units on
    hand and unit cost of the latest count on or before it; a day before the
    first count takes the first count, as an order line's unit cost does. Units
    sold, returned and received are summed from the order lines, returns and
    receipts onto their day.

## Rules every model follows

Found by building probe models with `scripts/dev_build.sh` on both warehouses.

- **Contracts.** dbt-duckdb 1.11 enforces a contract on the `external`
  (Parquet) marts: a mart declaring `bigint` for a text column fails with "This
  model has an enforced contract that failed", and the Parquet file has the
  declared types. On DuckDB the check is exact, so `decimal(18, 5)`, `double`
  or `decimal(38, 10)` where the contract says `decimal(18, 4)` fails. dbt-postgres
  creates the table from the contract and casts into it, so the same mismatch
  passes there, rounded. So every money column a mart computes (arithmetic
  changes a decimal's precision) ends in `cast(... as decimal(18, 4))`; one
  passed through unchanged from a `decimal(18, 4)` source already has the type
  and takes no cast (`docs/standards/sql.md`: a cast only changes a type). `mb
  check` relies on dbt's own contract check on both warehouses; no comparison
  with `catalog.json` is needed for types.
- **Types.** Contracts use only names both warehouses accept: `varchar`,
  `bigint`, `boolean`, `date`, `timestamp`, `decimal(18, 4)` for money and
  `double precision` for rates, ratios and hours.
- **Timestamps.** Staging turns every raw timestamp into UTC without a time
  zone, `created_at at time zone 'UTC' as order_created_timestamp` (type
  `timestamp`), and takes dates from that: `cast(created_at at time zone 'UTC' as
  date)`. A plain `cast(created_at as date)` uses the session's time zone, which
  on DuckDB is the machine's (`Europe/Copenhagen` on a developer's Mac), so an
  order at 00:18 Copenhagen time would land on the wrong day.
- **Cross-database macros.** Wrap an expression passed to `dbt.datediff` in
  parentheses (`"(orders.created_at at time zone 'UTC')"`): the DuckDB macro
  appends `::timestamp`, which binds tighter than `at time zone`. Cast
  `dbt.date_trunc` to `date`: Postgres returns a timestamp. `dbt.date_trunc("week", ...)`
  gives the Monday on both.
- **Test orders never leave staging.** Every `orders_base` model below staging
  that reads the staged orders filters `where not is_test_order` in its import
  CTE of orders and joins lines, refunds, returns and parcels to it with
  `inner join`. A mart that reads only intermediate models gets that from them.
  High-level models read those marts, so they never see a test order.
- **A model is read through one path.** A model that only one other model reads
  and that reads a parent its reader also reads is a loop in the DAG, and
  `dbt-project-evaluator` reports it as a rejoining of upstream concepts. Either
  the model carries the columns the reader needs from that parent, so the reader
  stops reading the parent (`int_orders_base__calculate_order_line_amounts`
  carries the order's columns), or it is folded into its reader
  (`fct_orders_base__orders` works out shipping excl VAT). A model with two
  readers is no loop and stays.
- **Keys.** Every id is `varchar`. A composite key gets a surrogate key named
  `<object>_sk` from `dbt_utils.generate_surrogate_key`.
- **Every mart** has `unique` and `not_null` on its primary key,
  `relationships` on its foreign keys to the marts its package may read (a base
  package its own, `ecommerce_high_level` every package's), `accepted_values` on
  every status and category, and an enforced contract. A foreign key from one
  base package into another is tested in `ecommerce_high_level` (Tests across
  packages), never in either base package.
- **Names and schemas.** Models land in the project's `staging`,
  `intermediate` and `marts` schemas, the name of their layer folder; on
  Postgres a run's marts go to `marts__<first 12 hex of MB_RUN_ID>`
  (`transform/macros/generate_schema_name.sql`, which `mb init` writes). The
  macro takes only the project's own models, the template's among them: another
  package's `marts/` folder, such as `dbt_project_evaluator`'s 33 models there,
  keeps dbt's naming and lands in the profile's schema.

Types in the tables below: `varchar`, `bigint`, `bool` (`boolean`), `date`,
`ts` (`timestamp`, UTC), `money` (`decimal(18, 4)`, EUR), `double`
(`double precision`).

## Staging contracts

The template declares 18 contract views, each with enforced column types and
`unique` and `not_null` on its primary key. Intermediate models read contracts,
never fillers. `transform/macros/staging_adapters.sql` registers the fillers
that each contract unions; a contract without a filler builds empty.
The staging tables below describe these contracts. Their `From` columns and
source names show one adapter's mapping, `sample_ecommerce`, whose fillers
live in `transform/sample_models/`. They do not require that raw source shape.

| Package | Contract models |
|---|---|
| `conversion_rates_base` | `stg_conversion_rates_base__rates` |
| `customers_base` | `stg_customers_base__customers` |
| `inventory_base` | `stg_inventory_base__inventory_snapshots`, `stg_inventory_base__stock_receipts` |
| `marketing_base` | `stg_marketing_base__ad_spend` |
| `orders_base` | `stg_orders_base__orders`, `stg_orders_base__order_discount_codes`, `stg_orders_base__order_lines`, `stg_orders_base__refunds`, `stg_orders_base__refund_lines`, `stg_orders_base__returns`, `stg_orders_base__fulfillments` |
| `planning_base` | `stg_planning_base__budget` |
| `products_base` | `stg_products_base__products`, `stg_products_base__variants` |
| `service_base` | `stg_service_base__complaints` |
| `stores_base` | `stg_stores_base__store_visits` |
| `web_analytics_base` | `stg_web_analytics_base__web_sessions` |

## Packages

| Package | Raw tables it stages | Marts |
|---|---|---|
| `orders_base` | `orders` and its `discount_codes` JSON list, `order_lines`, `refunds` and its `refund_lines` JSON list, `returns`, `fulfillments` | `fct_orders_base__orders`, `fct_orders_base__order_lines`, `fct_orders_base__order_costs`, `fct_orders_base__refund_lines`, `fct_orders_base__returns`, `fct_orders_base__customer_months`, `dim_orders_base__shipping_cities` |
| `products_base` | `products`, `variants` | `dim_products_base__products`, `dim_products_base__variants` |
| `customers_base` | `customers` | `dim_customers_base__customers` |
| `marketing_base` | `ad_spend` | `fct_marketing_base__ad_spend` |
| `web_analytics_base` | `web_sessions` | `fct_web_analytics_base__daily_sessions` |
| `inventory_base` | `inventory_snapshots`, `stock_receipts` | `fct_inventory_base__stock_snapshots`, `fct_inventory_base__stock_receipts` |
| `service_base` | `complaints` | `fct_service_base__complaints` |
| `planning_base` | `budget` | `fct_planning_base__targets`, `fct_planning_base__daily_targets` |
| `conversion_rates_base` | `rates` | `dim_conversion_rates_base__exchange_rates` |
| `ecommerce_high_level` | none: reads base marts only | `fct_ecommerce_high_level__order_line_profits`, `fct_ecommerce_high_level__daily_campaign_results`, `fct_ecommerce_high_level__variant_days`, `dim_ecommerce_high_level__variant_grades`, `dim_ecommerce_high_level__dates` |

Every package except `ecommerce_high_level` builds on its own, so the package
issues can land in any order. `ecommerce_high_level` needs them all. No model or
test of a base package reads another package's mart: the tests between base
packages belong to `ecommerce_high_level`. A test runs only when the selection
builds every model it reads: the project scaffold that `mb init` writes sets
`flags: indirect_selection: buildable`, so `dbt build --select orders_base`
leaves out the test that every order's customer exists, and a build of the
whole project, or of `+ecommerce_high_level`, runs it. dbt's default would run
it with `orders_base` alone, and fail because `dim_customers_base__customers`
was never built. Flags apply only from the root project, and the template does
not own or write `dbt_project.yml`.

The model's schema follows its layer folder through the project's
`generate_schema_name` macro, which `mb init` writes. Materialization comes from
the layer yml's `anchors:` block, merged into each model with `config: *layer`.

## orders_base

### Staging

Each contract keeps every row its fillers supply. Columns are listed as
contract column, type, sample raw column and meaning.

**`stg_orders_base__orders`**: one row per order, test and
cancelled orders included.

| Column | Type | From | Meaning |
|---|---|---|---|
| `order_id` | varchar | `order_id` | Primary key. |
| `order_number` | bigint | `order_number` | The number the customer sees; in the sample the day as `yyyymmdd` and the order's number that day, such as `202611030057`. |
| `customer_id` | varchar | `customer_id` | |
| `order_created_timestamp` | ts | `created_at` | When the order was placed. |
| `order_created_date` | date | `created_at` | The UTC day it was placed. |
| `order_updated_timestamp` | ts | `updated_at` | |
| `sales_channel` | varchar | `sales_channel` | Where it was placed: `web`, `app`, `marketplace`, `store`. |
| `is_online_shop_order` | bool | `sales_channel` | True for `web` and `app`, the orders web analytics tracks. |
| `location_id` | varchar | `location_id` | Store where the order was placed; null for other sales channels. |
| `landing_utm_source` | varchar | `landing_utm_source` | Null when the visit had none. |
| `landing_utm_medium` | varchar | `landing_utm_medium` | Null for a direct visit. |
| `landing_utm_campaign` | varchar | `landing_utm_campaign` | The campaign id of `ad_spend` the visit came from; null when none. |
| `channel` | varchar | `landing_utm_medium` | `channel_from_utm_medium(landing_utm_medium)` for online shop orders, else null. |
| `is_ad_order` | bool | `channel` | True when `channel` is `paid_search` or `paid_social`. |
| `currency_code` | varchar | `currency` | Upper case; always `EUR` in the sample. |
| `shipping_country_code` | varchar | `shipping_country_code` | Upper case: `DK`, `SE`, `DE`, `NL`. |
| `financial_status` | varchar | `financial_status` | Lower case: `paid`, `partially_refunded`, `refunded`, `voided`. |
| `fulfillment_status` | varchar | `fulfillment_status` | Lower case: `fulfilled`, `partial`, `unfulfilled`. |
| `order_cancelled_timestamp` | ts | `cancelled_at` | Null unless cancelled. |
| `is_cancelled_order` | bool | `cancelled_at` | True when cancelled before it shipped. |
| `cancellation_reason` | varchar | `cancel_reason` | `customer`, `fraud`, `inventory`, `other`; null unless cancelled. |
| `is_test_order` | bool | `is_test` | |
| `subtotal_incl_vat_eur` | money | `subtotal_price` | Lines after every discount, before shipping. |
| `discounts_incl_vat_eur` | money | `total_discounts` | Codes and bundle deals on the lines. |
| `shipping_price_incl_vat_eur` | money | `total_shipping_price` | |
| `vat_eur` | money | `total_tax` | |
| `order_total_incl_vat_eur` | money | `total_price` | |
| `transaction_fee_excl_vat_eur` | money | `transaction_fee` | 0 for store orders paid in cash. |

**`stg_orders_base__order_discount_codes`**: one row per code
used on an order, unnested from the order's `discount_codes` JSON list.

| Column | Type | From | Meaning |
|---|---|---|---|
| `order_discount_code_id` | varchar | `order_id` and the code's place in the list | Primary key. |
| `order_id` | varchar | `order_id` | Joins to the order. |
| `discount_code` | varchar | `code` | |
| `discount_code_type` | varchar | `type` | `percentage`, `fixed_amount`, `free_shipping`. |
| `discount_code_amount_incl_vat_eur` | money | `amount` | For `free_shipping`, the shipping it waived. |

**`stg_orders_base__order_lines`**: one row per order line.

| Column | Type | From | Meaning |
|---|---|---|---|
| `order_line_id` | varchar | `order_line_id` | Primary key. |
| `order_id`, `product_id`, `variant_id` | varchar | same | |
| `quantity` | bigint | `quantity` | |
| `list_unit_price_incl_vat_eur` | money | `original_unit_price` | List price per unit when ordered. |
| `unit_price_incl_vat_eur` | money | `unit_price` | Price per unit after a sale price. |
| `discount_incl_vat_eur` | money | `total_discount` | The line's share of codes and bundle deals. |
| `vat_rate` | double | `vat_rate` | |
| `is_gift_card` | bool | `is_gift_card` | |

**`stg_orders_base__refunds`**: one row per refund.

| Column | Type | From | Meaning |
|---|---|---|---|
| `refund_id` | varchar | `refund_id` | Primary key. |
| `order_id` | varchar | `order_id` | |
| `refund_created_timestamp`, `refund_created_date` | ts, date | `created_at` | When it was paid. |
| `refund_reason` | varchar | `reason` | `return`, `cancellation` (a line that could not be sent), `goodwill`. |
| `shipping_refund_incl_vat_eur` | money | `shipping_refund_amount` | |

**`stg_orders_base__refund_lines`**: one row per
order line a refund pays back, unnested from the refund's `refund_lines` JSON
list.

| Column | Type | From | Meaning |
|---|---|---|---|
| `refund_line_id` | varchar | `refund_id` and the line's place in the list | Primary key. |
| `refund_id` | varchar | `refund_id` | Joins to the refund. |
| `order_line_id` | varchar | `order_line_id` | |
| `refunded_quantity` | bigint | `quantity` | |
| `refund_incl_vat_eur` | money | `subtotal` | What the customer paid for those units, incl VAT. |
| `refund_vat_eur` | money | `total_tax` | The VAT in it. |

**`stg_orders_base__returns`**: one row per return.

| Column | Type | From | Meaning |
|---|---|---|---|
| `return_id` | varchar | `return_id` | Primary key. |
| `order_id`, `order_line_id` | varchar | same | |
| `return_requested_timestamp`, `return_requested_date` | ts, date | `requested_at` | |
| `return_received_timestamp` | ts | `received_at` | Null until received. |
| `returned_quantity` | bigint | `quantity` | |
| `return_reason` | varchar | `reason` | `size_too_small`, `size_too_large`, `not_as_described`, `damaged`, `changed_mind`, `other`. |
| `return_status` | varchar | `status` | `requested`, `in_transit`, `received`, `rejected`. |
| `return_resolution` | varchar | `resolution` | `refund`, `exchange`, `store_credit`. |
| `return_shipping_cost_excl_vat_eur` | money | `return_shipping_cost` | Prepaid label cost split over its lines; zero for store and rejected returns. |
| `return_handling_cost_excl_vat_eur` | money | `handling_cost` | Inspection and restocking; zero until received and for rejected returns. |

**`stg_orders_base__fulfillments`**: one row per parcel.

| Column | Type | From | Meaning |
|---|---|---|---|
| `fulfillment_id` | varchar | `fulfillment_id` | Primary key. |
| `order_id` | varchar | `order_id` | |
| `fulfillment_created_timestamp`, `fulfillment_created_date` | ts, date | `created_at` | When the carrier took it. |
| `carrier` | varchar | `carrier` | `postnord`, `dhl`, `gls`. |
| `delivery_status` | varchar | `status` | `in_transit`, `delivered`, `failed`. |
| `fulfillment_promised_delivery_date` | date | `promised_delivery_date` | |
| `fulfillment_delivered_timestamp`, `fulfillment_delivered_date` | ts, date | `delivered_at` | Null until delivered. |
| `shipping_cost_excl_vat_eur` | money | `shipping_cost` | What the carrier charges. |
| `packaging_cost_excl_vat_eur` | money | `packaging_cost` | |

### Intermediate

**`int_orders_base__calculate_order_line_amounts`**: one row per order line of
an order that is not a test order. Columns: `order_line_id`, `order_id`,
`customer_id`, `product_id`, `variant_id`, `order_created_timestamp`,
`order_created_date`, `sales_channel`, `shipping_country_code` and
`is_cancelled_order` (the order's, unchanged, so the order line mart reads no
staged orders), `quantity`, `vat_rate`, `is_gift_card`, and:

| Column | Type | Calculation |
|---|---|---|
| `gross_sales_excl_vat_eur` | money | `quantity * list_unit_price_incl_vat_eur / (1 + vat_rate)` |
| `net_sales_excl_vat_eur` | money | `(quantity * unit_price_incl_vat_eur - discount_incl_vat_eur) / (1 + vat_rate)` |
| `discounts_excl_vat_eur` | money | `gross_sales_excl_vat_eur - net_sales_excl_vat_eur`, after both are cast, so the three always add up |

Unit tests: `net_sales_remove_vat_at_the_line_rate` (the example in
`docs/standards/sql.md`: 2 units at 100.00 with 25.00 off at 0.25 give net
140.00, gross 160.00, discounts 20.00; 1 unit at 119.00 at 0.19 gives 100.00,
100.00, 0.00); `sale_price_and_code_both_count_as_discount` (list 100.00, paid
80.00, code 8.00, rate 0.25: gross 80.00, net 57.60, discounts 22.40);
`test_orders_are_left_out`; `a_line_carries_the_columns_of_its_order`.

**`int_orders_base__find_first_orders`**: one row per customer with at least
one order that was neither a test nor cancelled.

| Column | Type | Meaning |
|---|---|---|
| `customer_id` | varchar | Primary key. |
| `first_order_id` | varchar | The earliest such order; a tie on time goes to the lower order number. |
| `customer_first_order_timestamp`, `customer_first_order_date` | ts, date | When it was placed. |
| `customer_second_order_date` | date | The next such order's day; null when there is none yet. |

Unit tests: a cancelled order before the first is skipped; a customer whose
only order was cancelled has no row; a tie on time goes to the lower order
number; the second order's day is found and is null for a one-order customer.

**`int_orders_base__calculate_refund_line_amounts`**: one row per refund line
of an order that is not a test order: `refund_line_id`, `refund_id`,
`order_id`, `order_line_id`, `refund_created_timestamp`, `refund_created_date`,
`refund_reason`, `refunded_quantity`, and `refund_excl_vat_eur` (money,
`refund_incl_vat_eur - refund_vat_eur`). Unit tests: VAT comes off as the
source states it; a refund with two lines gives two rows with the refund's
reason and time.

**`int_orders_base__calculate_line_refunds_and_returns`**: one row per
order line with a refund or a return. Refunds and returns are each summed per
line before they are joined, so neither repeats the other.

| Column | Type | Meaning |
|---|---|---|
| `order_line_id` | varchar | Primary key. |
| `refunded_quantity` | bigint | Units paid back, for any reason. |
| `unsent_quantity` | bigint | Units refunded because they could not be sent (reason `cancellation`). |
| `refunds_excl_vat_eur` | money | Money paid back for the line, any reason. |
| `returned_quantity` | bigint | Units of returns with status `received`. |

Unit tests: a received return counts and an `in_transit` or `rejected` one does
not; a goodwill refund counts in `refunds_excl_vat_eur` and in neither
`unsent_quantity` nor `returned_quantity`; one refund line and two returns on a
line give one row with both totals right.

**`int_orders_base__calculate_order_deliveries`**: one row per order with at
least one parcel.

| Column | Type | Meaning |
|---|---|---|
| `order_id` | varchar | Primary key. |
| `time_to_ship_in_hours` | double | From placing the order to the first parcel's pickup: `dbt.datediff` in seconds over 3600. |
| `is_delivered_order` | bool | Every parcel delivered. |
| `is_delivered_on_time` | bool | Delivered, and every parcel on or before its promised date. |
| `shipping_cost_excl_vat_eur`, `packaging_cost_excl_vat_eur` | money | Summed over the parcels. |

Unit tests: two parcels with one late is delivered, not on time; a parcel in
transit makes the order not delivered; delivery on the promised day is on
time; hours run to the first parcel.

### Marts

**`fct_orders_base__orders`**: one row per order, test orders left out.

| Column | Type | Meaning |
|---|---|---|
| `order_id` | varchar | Primary key. Every row is a placed order. |
| `order_number`, `customer_id` | bigint, varchar | `customer_id` joins `dim_customers_base__customers`. |
| `order_created_timestamp`, `order_created_date` | ts, date | |
| `sales_channel`, `is_online_shop_order` | varchar, bool | As in staging. |
| `channel` | varchar | Term. Null for store and marketplace orders. |
| `landing_utm_source`, `landing_utm_medium`, `landing_utm_campaign` | varchar | As in staging. |
| `is_ad_order` | bool | Term. |
| `shipping_country_code`, `financial_status`, `fulfillment_status` | varchar | As in staging. |
| `shipping_city_id` | varchar | Joins `dim_orders_base__shipping_cities`. Null when the source gives no city. |
| `is_cancelled_order` | bool | Term. |
| `order_cancelled_timestamp`, `cancellation_reason` | ts, varchar | Null unless cancelled. |
| `has_discount_code` | bool | At least one code, of any type. |
| `is_first_order` | bool | Term. The customer's first order that went ahead. |
| `customer_first_order_date` | date | The day of that first order; null for a customer whose orders were all cancelled. |
| `is_early_order` | bool | Term. Not cancelled, and placed within 12 months of the customer's first order (before `dbt.dateadd("month", 12, customer_first_order_date)`). |
| `is_repeat_customer` | bool | Term. The customer's second order came within 90 days of the first. Same on every order of the customer. |
| `time_to_ship_in_hours` | double | Null when nothing has shipped. |
| `is_delivered_order`, `is_delivered_on_time` | bool | False when nothing has shipped. `is_delivered_on_time` is the term On time. |
| `delivery_status` | varchar | `failed`, `on_time`, `late`, `on_the_way` or `no_parcel`. A failed parcel wins over the rest. |
| `shipping_price_excl_vat_eur`, `shipping_refunds_excl_vat_eur` | money | What the customer paid for shipping and what was paid back, with VAT removed at the order's rate, the rate on its lines (every line of an order has the same one). 0 for a refund when there is none. |
| `transaction_fee_excl_vat_eur` | money | |

Tests: `accepted_values` on `sales_channel`, `channel`, `financial_status`,
`fulfillment_status`, `cancellation_reason`. That every `customer_id` is a
customer is tested in `ecommerce_high_level`. Unit tests: a customer with orders on day 0, day 30 and month 13
gets `is_first_order` on the first only, `is_repeat_customer` on all three,
`is_early_order` on the first two; a cancelled order is never first or early; a
`free_shipping` code sets `has_discount_code`; an order with no parcel has null
`time_to_ship_in_hours` and is not delivered; shipping comes off VAT at the
order's rate (49.00 at 0.25 gives 39.20, no shipping refund gives 0, two
shipping refunds add up, a test order gets no row).

**`fct_orders_base__order_lines`**: one row per order line, test orders left
out.

| Column | Type | Meaning |
|---|---|---|
| `order_line_id` | varchar | Primary key. |
| `order_id`, `customer_id`, `product_id`, `variant_id` | varchar | Join the orders, customers, products and variants marts. `relationships` from `order_id` to the orders mart; the variant is tested in `ecommerce_high_level`. |
| `order_created_timestamp`, `order_created_date` | ts, date | The order's. |
| `sales_channel`, `shipping_country_code` | varchar | The order's. |
| `is_cancelled_order` | bool | The order's. |
| `is_gift_card` | bool | |
| `is_sold_item` | bool | Term. Not a gift card, and the order was not cancelled. |
| `quantity` | bigint | Units on the line. |
| `vat_rate` | double | |
| `gross_sales_excl_vat_eur`, `discounts_excl_vat_eur`, `net_sales_excl_vat_eur` | money | From `int_orders_base__calculate_order_line_amounts`; net is before refunds. |
| `refunded_quantity`, `unsent_quantity`, `returned_quantity` | bigint | 0 when none. |
| `refunds_excl_vat_eur` | money | 0 when none. |
| `returned_gross_sales_excl_vat_eur` | money | `gross_sales_excl_vat_eur * returned_quantity / quantity`. |

Unit tests: a gift card line and a line of a cancelled order are not sold
items; a line with no refund or return gets zeros, not nulls; returned gross
sales are the returned share of gross sales.

**`fct_orders_base__order_costs`**: one row per order and cost type, test orders
left out.

| Column | Type | Meaning |
|---|---|---|
| `order_cost_sk` | varchar | Primary key, from `order_id` and `order_cost_type`. |
| `order_id` | varchar | |
| `order_created_date`, `is_cancelled_order` | date, bool | The order's. |
| `order_cost_type` | varchar | `shipping_out` and `packaging` (orders with a parcel), `payment_fees` (every order). |
| `order_cost_excl_vat_eur` | money | |

Unit tests: an order with two parcels gives one `shipping_out` row with both
parcels' cost; a store order gives one `payment_fees` row.

**`fct_orders_base__refund_lines`**: one row per refund line, test orders left
out: the columns of `int_orders_base__calculate_refund_line_amounts`, plus the
order's `order_created_date` and `is_cancelled_order`. Primary key
`refund_line_id`; `accepted_values` on `refund_reason`. Unit test: a refund
paid a month after the order keeps the order's date.

**`fct_orders_base__returns`**: one row per return, test orders left out.

| Column | Type | Meaning |
|---|---|---|
| `return_id` | varchar | Primary key. |
| `order_id`, `order_line_id`, `product_id`, `variant_id` | varchar | `relationships` from `order_line_id` to the order lines mart; the variant is tested in `ecommerce_high_level`. |
| `order_created_date` | date | The order's, so a return counts against the order it came from. |
| `is_sold_item` | bool | The line's, so return metrics filter returns as they filter lines. |
| `return_requested_timestamp`, `return_requested_date`, `return_received_timestamp` | ts, date, ts | |
| `return_reason` | varchar | Term. |
| `return_status` | varchar | |
| `is_returned_item` | bool | Term. True when the return was received and accepted (`received`); false while on its way or when rejected. |
| `returned_quantity` | bigint | |
| `returned_gross_sales_excl_vat_eur` | money | The line's gross sales per unit times `returned_quantity`. |
| `refunded_excl_vat_eur` | money | A refund names order lines, never a return, so the line's `return` refunds are split over its returns that make a refund (`received`, resolution `refund`) by returned units: each takes refunds times its `returned_quantity` over the units of all such returns on the line. 0 for an exchange, store credit, rejected return or one not yet received. |

Unit tests: only `received` is a returned item; the value is at the line's list
price excl VAT; two refunded returns of 1 and 2 units share one return refund
of 30.00 as 10.00 and 20.00, and an exchange on the line gets 0. The singular
test `assert_orders_base__return_refunds_equal_refund_lines` checks, per line
with a refunded return, that the returns' refunded value sums to the line's
`return` refunds, to the cent.

**`fct_orders_base__customer_months`**: one row per customer and calendar
month, from the month of their first order to the last month with an order in
the data.

| Column | Type | Meaning |
|---|---|---|
| `customer_month_sk` | varchar | Primary key, from `customer_id` and `month_start_date`. |
| `customer_id` | varchar | |
| `month_start_date` | date | The month's first day. |
| `customer_first_order_date` | date | |
| `months_since_first_order` | bigint | 0 in the month of the first order. |
| `has_order_in_month` | bool | An order that went ahead in the month. |
| `is_active_customer` | bool | Term. An order that went ahead in the 365 days up to the month's last day (`dbt.last_day`). |

Unit tests: orders in January and March give a February row with no order; the
customer stays recent for 365 days after an order and not after; a cancelled
order counts for neither flag.

**`dim_orders_base__shipping_cities`**: one row per city that orders ship to,
test orders left out.

| Column | Type | Meaning |
|---|---|---|
| `shipping_city_id` | varchar | Primary key: the country code, a hyphen and the city, such as `DK-Aarhus`. |
| `shipping_city`, `shipping_country_code` | varchar | As in staging. |
| `latitude`, `longitude` | double | The average place of the city's orders, rounded to two decimals, about a kilometre, so no address shows. Null when the orders have no coordinates. |

Unit tests: two orders to one city give one row at their average; a test order
and an order with no city give none.

## products_base

**`stg_products_base__products`**: `product_id` (key),
`product_title` (`title`), `product_category` (`category`: `apparel`,
`footwear`, `accessories`, `home`, `gift_card`), `product_subcategory`, `brand`,
`is_gift_card`, `product_created_timestamp`, `product_updated_timestamp`.

**`stg_products_base__variants`**: `variant_id` (key),
`product_id`, `sku`, `size` (null for home, accessories and the gift card),
`color`, `list_price_incl_vat_eur` (`price`, today's), `unit_cost_excl_vat_eur`
(`unit_cost`, today's), `is_active_variant` (`is_active`),
`variant_created_timestamp`, `variant_updated_timestamp`.

**`dim_products_base__products`**: one row per product: every staged column
but `product_updated_timestamp`. Tag `no_logic`.

**`dim_products_base__variants`**: one row per variant, with its product's
`product_title`, `product_category`, `product_subcategory`, `brand` and
`is_gift_card`, every staged variant column but `variant_updated_timestamp`,
and `is_variant_for_sale` (bool, term): active and not a gift card. Unit tests:
a discontinued variant and the gift card are not for sale; an active apparel
variant is.

## customers_base

**`stg_customers_base__customers`**: `customer_id` (key),
`customer_created_timestamp`, `customer_created_date`,
`customer_updated_timestamp`, `customer_email` (`email`, personal, tagged
`pii` on the source), `customer_country_code` (upper case),
`has_marketing_consent` (`accepts_marketing`).

**`dim_customers_base__customers`**: one row per customer: every staged column
but `customer_updated_timestamp`, so it holds `customer_email`. Tag `no_logic`.
A customer created at a newsletter sign-up may have no order.

## marketing_base

**`stg_marketing_base__ad_spend`**:

| Column | Type | From | Meaning |
|---|---|---|---|
| `ad_spend_sk` | varchar | `date`, `platform`, `campaign_id` | Primary key. |
| `ad_spend_date` | date | `date` | |
| `platform` | varchar | `platform` | `google_ads`, `meta_ads`, `tiktok_ads`, `email`, `affiliate`. |
| `campaign_id`, `campaign_name` | varchar | same | |
| `campaign_type` | varchar | `campaign_type` | `search`, `shopping`, `prospecting`, `retargeting`, `newsletter`, `affiliate`. |
| `utm_source`, `utm_medium` | varchar | same | What the campaign's links carry. |
| `channel` | varchar | `utm_medium` | `channel_from_utm_medium(utm_medium)`. |
| `is_paid_ads` | bool | `platform` | Term Paid ads: `google_ads`, `meta_ads`, `tiktok_ads`. |
| `impressions`, `clicks` | bigint | same | |
| `marketing_spend_excl_vat_eur` | money | `spend` | Affiliate spend is commission. |
| `platform_conversions` | bigint | `platform_conversions` | Purchases the platform claims for the campaign that day. |
| `platform_conversion_value_excl_vat_eur` | money | `platform_conversion_value` | Value the platform claims, as reported by the shop's pixel. |

Unit test on the sample filler: every `utm_medium` maps to its channel, and
only the three ad platforms are paid ads.

**`fct_marketing_base__ad_spend`**: one row per day, platform and campaign,
every staged column. Tag `no_logic`.

## web_analytics_base

**`stg_web_analytics_base__web_sessions`**: `daily_sessions_sk`
(key, from `date`, `channel`, `device`), `session_date` (`date`), `channel`,
`device` (`desktop`, `mobile`, `tablet`), `sessions`,
`sessions_with_add_to_cart`, `sessions_with_checkout_started`,
`sessions_with_purchase`, `engaged_sessions` (bigint, same raw column names).

**`fct_web_analytics_base__daily_sessions`**: one row per day, channel and
device, every staged column. Tag `no_logic`. `sessions` counts tracked visits:
one session is the term Tracked visit.

## inventory_base

**`stg_inventory_base__inventory_snapshots`**:
`stock_snapshot_sk` (key, from `snapshot_date`, `variant_id`, `warehouse_id`),
`stock_snapshot_date` (a Monday), `variant_id`, `warehouse_id` (`wh_cph` online,
`wh_stores` the stores), `units_on_hand`, `unit_cost_excl_vat_eur`.

**`stg_inventory_base__stock_receipts`**: `stock_receipt_id`
(key, `receipt_id`), `variant_id`, `warehouse_id`, `stock_received_timestamp`,
`stock_received_date` (`received_at`), `received_units` (`units`),
`unit_cost_excl_vat_eur`, `supplier_id`, `purchase_order_number`.

**`fct_inventory_base__stock_snapshots`**: one row per Monday, variant and
warehouse: the staged columns, plus `stock_value_at_cost_excl_vat_eur` (money,
`units_on_hand * unit_cost_excl_vat_eur`) and `is_out_of_stock` (bool, term:
no units on hand). Unit tests: the value is units times cost; 0 units is out of
stock and 1 is not.

**`fct_inventory_base__stock_receipts`**: one row per delivery, every staged
column. Tag `no_logic`.

That the variant of every count and every delivery exists is tested in
`ecommerce_high_level`.

## service_base

**`stg_service_base__complaints`**: `complaint_id` (key),
`order_id`, `complaint_created_timestamp`, `complaint_created_date`,
`complaint_category` (`category`: `late_delivery`, `damaged_item`,
`wrong_item`, `quality`, `missing_item`, `other`), `contact_channel` (`email`,
`chat`, `phone`), `complaint_first_responded_timestamp` (`first_response_at`,
null until answered), `complaint_resolved_timestamp` (null while open).

**`fct_service_base__complaints`**: one row per case, every staged column. Tag
`no_logic`. Complaints of test orders stay: none exist, and the service team
counts every case. That every complaint's order exists is tested in
`ecommerce_high_level`.

## stores_base

**`stg_stores_base__store_visits`**: one row per day and store:
`daily_store_visits_sk` (key), `store_visit_date`, `location_id`, `store_visits`.
The sample maps `visit_date`, `location_id` and `visits` into these columns.

## planning_base

**`stg_planning_base__budget`**: one row per planned metric, series and month:
`target_sk` (key), `metric_name`, `series`, `month_start_date`, `target_value`.
The sample maps `metric`, the constant `budget`, `month_start_date` and `value`.

**`fct_planning_base__targets`**: one row per planned metric, series and month
(`target_sk` key, `metric_name`, `series`, `month_start_date`, `target_value`).
Tag `no_logic`. The sample budget covers whole calendar years.

**`fct_planning_base__daily_targets`**: one row per planned metric, series and
day, the month's value spread evenly over the month's days: `daily_target_sk`
(key), `metric_name`, `series`, `target_date` and `target_value` (decimal(18,
4)). A day gets the month's value over its days cut to 4 decimals, and the
month's last day takes the rest, so a month's days add up to its value
exactly. Even phasing is a simplification: a shop that phases its plan
supplies one row per metric and day and reads it in place of the spread. A base
package may not read `dim_ecommerce_high_level__dates`, so the plan metrics keep
only the days that table holds.

## conversion_rates_base

The exchange rates every currency conversion reads. The sample shop sells in
EUR only, so no template model converts anything; the package and the four
conversion macros (`macros/currency_conversion/`) build on the sample's rates
so a project with a second currency has them ready
(`docs/standards/modeling.md`, Money in more than one currency).

**`stg_conversion_rates_base__rates`**:
`published_exchange_rate_sk` (key, from the day and currency),
`exchange_rate_published_date`, `base_currency_code`, `currency_code` (both
upper case) and `exchange_rate` (`decimal(18, 6)`).

**`int_conversion_rates_base__fill_every_date`**: one row per day and
currency in the dbt var `accepted_currencies`, from the first published rate
to 180 days past the last (the dbt var `conversion_rates_days_ahead`). Each
published rate holds from its day until the currency's next one, and each day
of a spine takes the rate whose span it falls in: a range join, so no day is
compared with every rate. A day never takes a rate published after it, and a
day before a currency's first rate has no row for it. The base currency is at
1 on every day. Unit-tested over a weekend, a currency first published on a
Monday and one outside `accepted_currencies`.

**`dim_conversion_rates_base__exchange_rates`**: one row per day and
currency, every column of the intermediate model: `exchange_rate_sk` (key),
`exchange_rate_date`, `base_currency_code`, `currency_code`, `exchange_rate`,
`exchange_rate_published_date` and `is_carried_forward_exchange_rate`. Tag
`no_logic`. Tested: the key, both currency codes in `accepted_currencies`,
every rate above 0, and (singular tests) a rate on every day from each
currency's first to the last day, and the four macros converting 100 of
every currency into and out of the first accepted currency to the amount the
rates give.

## ecommerce_high_level

### Intermediate

**`int_ecommerce_high_level__find_line_unit_costs`**: one row per order
line of `fct_orders_base__order_lines`: `order_line_id`, the line's columns the
profit mart reads (ids, `order_created_date`, `shipping_country_code`,
`is_cancelled_order`, `is_sold_item`, `quantity`, `unsent_quantity`,
`returned_quantity`, `net_sales_excl_vat_eur`, `refunds_excl_vat_eur`) and its
variant's `product_category`, so the profit mart reads no order line or variant
itself, and `unit_cost_excl_vat_eur`, the variant's unit cost from the latest stock count
on or before the order day. Counts are every Monday and the unit cost of a
variant is the same in both warehouses, so this is the count of the Monday of
the order's week (`cast(dbt.date_trunc("week", ...) as date)`). An order placed
before the first count takes the variant's first count. A gift card costs 0.
Unit tests: a Wednesday order takes its Monday's cost; an order before the
first count takes the first; a gift card is 0; every line carries its
variant's category.

**`int_ecommerce_high_level__calculate_return_rates`**: one row per
product category, shipping country and month, from the first to the last month
of order lines: `expected_return_rate_sk` (key), `product_category`,
`shipping_country_code`, `month_start_date`, `expected_return_rate` (double):
over sold items, the sum of `net_sales_excl_vat_eur * returned_quantity /
quantity` over the sum of `net_sales_excl_vat_eur`, for orders placed in months
M-13 to M-2, where M is the row's month; for the history's first two months,
its first 12 months instead.
Unit tests: the window takes M-13 to M-2 and nothing nearer; a month with no
past uses the first year; a category with sales and no returns gets 0.

**`int_ecommerce_high_level__calculate_daily_movements`**: one row per
variant, warehouse and day with a sale, a return or a receipt:
`variant_day_sk` (key, from `variant_id`, `warehouse_id`, `calendar_date`),
`variant_id`, `warehouse_id`, `calendar_date`, `units_sold` (the quantity of
sold items, on the order's day, as the template's sell-through and units sold
per week count them; store orders sell from `wh_stores`, the rest from
`wh_cph`), `units_returned` (`returned_quantity` of those lines, on the
order's day), `units_received` (on the delivery's `stock_received_date`), each
0 when none. Unit tests: a store order counts in `wh_stores`; a cancelled
order and a gift card sell nothing; a sale and a delivery on one day give one
row.

**`int_ecommerce_high_level__create_variant_days`**: the grid of decision 12,
one row per variant, warehouse and day. The grid starts on the first stock
count of all (the earliest `stock_snapshot_date`): before any count, stock is
unknown, and a grid that started earlier would give the opening stock of only
the few pairs that sold in those days (at scale 1, 20 pairs and 370 units
against 1,965 pairs and 24,259 units on the first count), which made
all-history sell-through 0.85 instead of 0.36. From there, a variant and
warehouse get rows from the first day with a movement (above) or a count in
`fct_inventory_base__stock_snapshots`, whichever is earlier, to the last
`calendar_date` of `dim_ecommerce_high_level__dates`, one per day of that mart.
Sales before the first count stay in every order-based metric; only the stock
metrics, which read the grid, start at the first count.

| Column | Type | Meaning |
|---|---|---|
| `variant_day_sk` | varchar | Primary key, from `variant_id`, `warehouse_id`, `calendar_date`. |
| `variant_id`, `warehouse_id` | varchar | |
| `calendar_date` | date | |
| `stock_counted_date` | date | The count the day carries: the latest `stock_snapshot_date` on or before the day, or the first one for a day before it. Null only if the warehouse never counted the variant, which the sample never has. |
| `units_on_hand`, `unit_cost_excl_vat_eur` | bigint, money | That count's. Null when `stock_counted_date` is. |
| `units_sold`, `units_returned`, `units_received` | bigint | The day's movements; 0 on a day without any. |
| `data_start_date` | date | The first day of `dim_ecommerce_high_level__dates`, the same on every row, so the variant day mart can tell a day with too short a history for dead stock without reading the dates mart a second time. |

Units on hand do not move between counts: a Wednesday shows the Monday's count
even after the Tuesday's sales. Unit tests: a Wednesday carries its Monday's
count and the next Monday its own; a sale on the Friday before a variant's
first count gets a row, carrying that first count; the rows run from the first
sale, delivery or count to the last day with no gap; a day without movements
has zeros.

### Marts

**`fct_ecommerce_high_level__order_line_profits`**: one row per order line, test
orders left out.

| Column | Type | Meaning |
|---|---|---|
| `order_line_id` | varchar | Primary key; joins `fct_orders_base__order_lines`. |
| `order_id`, `customer_id`, `product_id`, `variant_id` | varchar | |
| `order_created_date` | date | |
| `is_cancelled_order`, `is_sold_item` | bool | As on the order line. |
| `product_category` | varchar | From the variant. |
| `net_sales_excl_vat_eur`, `refunds_excl_vat_eur` | money | As on the order line. |
| `unit_cost_excl_vat_eur` | money | From the unit costs model. |
| `cost_of_goods_sold_excl_vat_eur` | money | `unit_cost * (quantity - unsent_quantity - returned_quantity)`: only units the customer kept. |
| `expected_return_rate` | double | The rate of the line's category, shipping country and order month. |
| `expected_returns_excl_vat_eur` | money | `(net_sales - refunds) * expected_return_rate`: nothing for a line already refunded. |
| `expected_cost_of_goods_kept_excl_vat_eur` | money | `cost_of_goods_sold * (1 - expected_return_rate)`. |

Unit tests: cost of goods leaves out unsent and returned units; expected returns
work on net sales after refunds, so a fully refunded line expects none; a gift
card has no cost.

**`fct_ecommerce_high_level__daily_campaign_results`**: one row per day,
platform and campaign, the grain of `fct_marketing_base__ad_spend`, with the
orders each campaign brought that day.

| Column | Type | Meaning |
|---|---|---|
| `ad_spend_sk` | varchar | Primary key. |
| `ad_spend_date`, `platform`, `campaign_id`, `campaign_name`, `campaign_type`, `channel` | date, varchar | As on ad spend. |
| `is_paid_ads` | bool | Term. |
| `impressions`, `clicks` | bigint | |
| `marketing_spend_excl_vat_eur` | money | |
| `attributed_orders` | bigint | Orders that went ahead whose `landing_utm_campaign` is the campaign, placed that day. |
| `attributed_net_sales_excl_vat_eur` | money | Their net sales after refunds, sold items only. |
| `attributed_contribution_before_marketing_excl_vat_eur` | money | Their net sales after refunds, less expected returns and the expected cost of goods kept, all of sold items only, and less their order costs. |

Orders that name a campaign with no spend that day are not here. Unit tests:
two orders of one campaign and day add up; a cancelled order is not attributed;
a day without orders has zeros.

**`fct_ecommerce_high_level__variant_days`**: one row per variant, warehouse
and day, the grain of `int_ecommerce_high_level__create_variant_days`: every
day a variant could sell from a warehouse, so every sold unit is on a row. The
sample gives about 1.7 million rows, with a row for the day of each of its
16,130 sold units.

| Column | Type | Meaning |
|---|---|---|
| `variant_day_sk` | varchar | Primary key, from `variant_id`, `warehouse_id`, `calendar_date`. |
| `variant_id`, `product_id`, `warehouse_id` | varchar | `relationships` from `variant_id` to `dim_products_base__variants`, which says whether the variant is for sale. |
| `calendar_date` | date | Relates the grid to `dim_ecommerce_high_level__dates`. |
| `stock_counted_date` | date | The count the day carries, as in the grid. |
| `units_on_hand`, `unit_cost_excl_vat_eur` | bigint, money | That count's. |
| `stock_value_at_cost_excl_vat_eur` | money | `units_on_hand * unit_cost_excl_vat_eur`. |
| `is_out_of_stock` | bool | Term: the count has no units on hand. False when the warehouse never counted the variant. |
| `units_sold`, `units_returned`, `units_received` | bigint | On the day; 0 when none. |
| `units_sold_in_last_28_days` | bigint | Units sold in the 28 days up to and including this one. |
| `is_dead_stock` | bool | Term, from the product's day: true only when positive stock is recorded for the product that day, summed over its variants and warehouses, and no unit of it was sold, in any warehouse, and none received, in the 91 days up to and including the day. Zero, negative or unknown stock is never dead. A day less than 91 days after `data_start_date` is never dead stock: its history is too short to tell. |

Unit tests: the 28 days take the day itself and leave out the 29th day back; a
day carried from a count of 0 units is out of stock; a sale 70 days before keeps
a product's stock alive; a delivery 35 days before keeps it alive; 91 days with
neither and recorded stock is dead; day 60 of the data is never dead.

On `duckdb` this mart is incremental, with the template's `changed_rows`
strategy: the whole grid is computed and only the rows that differ are written,
sorted by `calendar_date` and not partitioned. It holds only what was true on
the day; today's attributes of a variant are on its dimensions.

**`dim_ecommerce_high_level__variant_grades`**: one row per variant, with
`abc_grade` (`a`, `b` or `c`) by its net sales in the 365 days to the build's
last day. Datasets relate variant days to it on `variant_id`.

**`dim_ecommerce_high_level__dates`**: one row per day from the first to the
last order day: `calendar_date` (date, key). Every dataset relates each fact's
date to it, so metrics that divide numbers from two marts (spend and sales,
sessions and orders) share one date. Unit test: the days run from the first
order to the last with no gap.

### Tests across packages

A foreign key from one base package's mart into another's is tested here, as a
singular test in `tests/ecommerce_high_level/`. Each test returns the rows whose
key has no match, so it passes when it returns none.

| Test | Returns |
|---|---|
| `assert_ecommerce_high_level__order_customers_exist` | rows of `fct_orders_base__orders` whose `customer_id` is not in `dim_customers_base__customers` |
| `assert_ecommerce_high_level__grid_units_sold_equal_order_lines` | one row when the grid's total `units_sold` differs from the quantity of sold items in the order lines placed on or after the grid's first day, so no sold unit drops out of the grid |
| `assert_ecommerce_high_level__order_line_variants_exist` | rows of `fct_orders_base__order_lines` whose `variant_id` and `product_id` match no row of `dim_products_base__variants` |
| `assert_ecommerce_high_level__return_variants_exist` | the same for `fct_orders_base__returns` |
| `assert_ecommerce_high_level__stock_snapshot_variants_exist` | rows of `fct_inventory_base__stock_snapshots` whose `variant_id` is not in `dim_products_base__variants` |
| `assert_ecommerce_high_level__stock_receipt_variants_exist` | the same for `fct_inventory_base__stock_receipts` |
| `assert_ecommerce_high_level__complaint_orders_exist` | rows of `fct_service_base__complaints` whose `order_id` is not in `fct_orders_base__orders` |

The line's customer needs no test of its own: it is the order's.

## Terms

| Term | Column | Mart |
|---|---|---|
| Placed order | `order_id`: every row of the orders mart is one | `fct_orders_base__orders` |
| Cancelled order | `is_cancelled_order` | `fct_orders_base__orders`, copied to the line, cost, refund and profit marts |
| Sold item | `is_sold_item`; one unit of `quantity` is one sold item | `fct_orders_base__order_lines` |
| Returned item | `is_returned_item`; one unit of `returned_quantity` is one | `fct_orders_base__returns` |
| First order | `is_first_order` | `fct_orders_base__orders` |
| Repeat customer | `is_repeat_customer` | `fct_orders_base__orders` |
| Active customer | `is_active_customer` | `fct_orders_base__customer_months` |
| Ad order | `is_ad_order` | `fct_orders_base__orders` |
| Paid ads | `is_paid_ads` | `fct_marketing_base__ad_spend` |
| Tracked visit | `sessions`: one session is one tracked visit | `fct_web_analytics_base__daily_sessions` |
| Dead stock | `is_dead_stock` | `fct_ecommerce_high_level__variant_days` |
| Out of stock | `is_out_of_stock` | `fct_inventory_base__stock_snapshots`, carried onto each day of `fct_ecommerce_high_level__variant_days` |
| Variant for sale | `is_variant_for_sale` | `dim_products_base__variants` |
| ABC grade | `abc_grade` | `dim_ecommerce_high_level__variant_grades` |
| On time | `is_delivered_on_time` | `fct_orders_base__orders` |
| Early order | `is_early_order` | `fct_orders_base__orders` |
| Channel | `channel` | `fct_orders_base__orders`, `fct_marketing_base__ad_spend`, `fct_web_analytics_base__daily_sessions` |
| Return reason | `return_reason` | `fct_orders_base__returns` |

## Coverage of the 58 metrics

Marts by short name: `orders`, `lines` and `costs` are
`fct_orders_base__orders`, `__order_lines` and `__order_costs`; `profits` is
`fct_ecommerce_high_level__order_line_profits`; `campaigns`,
`variant_days` the other high-level facts; `customer_months`, `returns`,
`ad_spend`, `sessions`, `complaints` as named above. "Sold" means
`where is_sold_item`; "Went ahead" means `where not is_cancelled_order`. A metric
built from two marts relates both through `dim_ecommerce_high_level__dates` or
`order_id`. `latest_` and `opening_` metrics take the last or first
`calendar_date` (or `month_start_date`) in the period.

| Metric | Computed from |
|---|---|
| `total_net_sales_excl_vat` | lines: sum `net_sales_excl_vat_eur` - sum `refunds_excl_vat_eur`, sold |
| `total_gross_sales_excl_vat` | lines: sum `gross_sales_excl_vat_eur`, sold |
| `total_discounts_excl_vat` | lines: sum `discounts_excl_vat_eur`, sold |
| `number_of_orders` | orders: count `order_id`, went ahead |
| `average_order_value_excl_vat` | total net sales / number of orders |
| `average_number_of_items_per_order` | lines: sum `quantity`, sold / number of orders |
| `discount_rate` | total discounts / total gross sales |
| `share_of_total_net_sales_excl_vat` | total net sales / total net sales over the whole breakdown |
| `average_sales_price_excl_vat` | total net sales / lines: sum `quantity`, sold |
| `average_discount_per_order_excl_vat` | total discounts / number of orders |
| `total_cost_of_goods_sold_excl_vat` | profits: sum `cost_of_goods_sold_excl_vat_eur`, sold |
| `total_gross_profit_excl_vat` | total net sales - total cost of goods sold |
| `gross_margin_rate` | total gross profit / total net sales |
| `total_expected_returns_excl_vat` | profits: sum `expected_returns_excl_vat_eur`, sold |
| `total_order_costs_excl_vat` | costs: sum `order_cost_excl_vat_eur`, went ahead; split by `order_cost_type` |
| `average_order_costs_per_order_excl_vat` | total order costs / number of orders |
| `total_contribution_before_marketing_excl_vat` | total net sales - total expected returns - profits: sum `expected_cost_of_goods_kept_excl_vat_eur`, sold - total order costs |
| `total_expected_contribution_profit_excl_vat` | contribution before marketing - total marketing spend |
| `expected_contribution_margin_rate` | expected contribution profit / total net sales |
| `average_expected_contribution_profit_per_order_excl_vat` | expected contribution profit / number of orders |
| `return_rate_items` | lines: sum `returned_quantity` / sum `quantity`, sold; by reason, returns: sum `returned_quantity` where `is_returned_item`, sold |
| `return_rate_value` | lines: sum `returned_gross_sales_excl_vat_eur` / sum `gross_sales_excl_vat_eur`, sold |
| `expected_return_rate_value` | total expected returns / total net sales |
| `total_refunds_excl_vat` | lines: sum `refunds_excl_vat_eur`, sold |
| `cancellation_rate` | orders: count where `is_cancelled_order` / count `order_id` |
| `number_of_new_customers` | orders: count where `is_first_order` |
| `returning_customer_rate` | number of returning customers / number of ordering customers |
| `repeat_purchase_rate` | orders: count where `is_first_order` and `is_repeat_customer` / number of new customers |
| `average_customer_lifetime_value_excl_vat` | profits: sum (`net_sales` - `refunds` - `cost_of_goods_sold`), sold, where the order `is_early_order`, by `customer_first_order_date` / number of new customers |
| `number_of_active_customers` | customer_months: count where `is_active_customer`, latest month |
| `number_of_ordering_customers` | orders: count distinct `customer_id`, went ahead |
| `number_of_returning_customers` | number of ordering customers - number of new customers |
| `average_number_of_orders_per_customer` | number of orders / number of ordering customers |
| `cohort_retention_rate` | customer_months: count where `has_order_in_month` at `months_since_first_order` N / count at 0, by `customer_first_order_date` month |
| `total_marketing_spend_excl_vat` | ad_spend: sum `marketing_spend_excl_vat_eur`; split by `channel`, `platform` |
| `customer_acquisition_cost_excl_vat` | total marketing spend / number of new customers |
| `number_of_sessions` | sessions: sum `sessions` |
| `conversion_rate` | orders: count where `is_online_shop_order`, went ahead / number of sessions |
| `return_on_ad_spend` | campaigns: sum `attributed_net_sales_excl_vat_eur` / sum `marketing_spend_excl_vat_eur`, where `is_paid_ads` |
| `marketing_efficiency_ratio` | total net sales / total marketing spend |
| `profit_on_ad_spend` | campaigns: sum `attributed_contribution_before_marketing_excl_vat_eur` / sum `marketing_spend_excl_vat_eur`, where `is_paid_ads` |
| `add_to_cart_rate` | sessions: sum `sessions_with_add_to_cart` / sum `sessions` |
| `checkout_conversion_rate` | orders: count where `is_online_shop_order`, went ahead / sessions: sum `sessions_with_checkout_started` |
| `customer_lifetime_value_to_acquisition_cost_ratio` | average customer lifetime value / customer acquisition cost |
| `latest_total_stock_value_at_cost_excl_vat` | variant_days: sum `stock_value_at_cost_excl_vat_eur`, latest day |
| `latest_number_of_units_on_hand` | variant_days: sum `units_on_hand`, latest day |
| `opening_number_of_units_on_hand` | variant_days: sum `units_on_hand`, first day |
| `number_of_units_received` | variant_days: sum `units_received` |
| `average_number_of_units_sold_per_week` | variant_days: sum `units_sold_in_last_28_days` / 4, latest day |
| `sell_through_rate` | variant_days: (sum `units_sold` - sum `units_returned`) / (opening units on hand + sum `units_received`) |
| `latest_weeks_of_stock_cover` | latest units on hand / average units sold per week |
| `latest_total_dead_stock_value_at_cost_excl_vat` | variant_days: sum `stock_value_at_cost_excl_vat_eur` where `is_dead_stock`, latest day |
| `latest_share_of_variants_out_of_stock` | variant_days: count where the variant is for sale and `is_out_of_stock` / count where the variant is for sale, latest day |
| `gross_margin_return_on_inventory` | total gross profit / variant_days: average over days of sum `stock_value_at_cost_excl_vat_eur` |
| `inventory_turnover_ratio` | total cost of goods sold / the same average stock value |
| `median_time_to_ship_in_hours` | orders: median `time_to_ship_in_hours`, went ahead |
| `on_time_delivery_rate` | orders: count where `is_delivered_on_time` / count where `is_delivered_order` |
| `late_delivery_rate` | orders: count where `is_delivered_order` less count where `is_delivered_on_time` / count where `is_delivered_order` |
| `complaint_rate` | complaints: count `complaint_id` / number of orders |

## Reconciliation

The end-to-end test checks `total_net_sales_excl_vat` for a closed month
against the raw tables, with every exclusion written out: test orders out,
cancelled orders out, gift card lines out, sale prices and discounts subtracted,
VAT removed at each line's own rate, and refunds of those lines subtracted
whenever they were paid. Days are UTC days. Each line's net sales is cast to
`decimal(18, 4)` as the model does, so both sides must agree to the cent.

```sql
with
    orders as (
        select order_id
        from raw_sample_ecommerce.orders
        where
            not is_test
            and cancelled_at is null
            and cast(created_at at time zone 'UTC' as date)
            between date '2026-09-01' and date '2026-09-30'
    ),

    order_lines as (
        select
            order_lines.order_line_id,
            cast(
                (order_lines.quantity * order_lines.unit_price - order_lines.total_discount)
                / (1 + order_lines.vat_rate) as decimal(18, 4)
            ) as net_sales_excl_vat_eur
        from raw_sample_ecommerce.order_lines as order_lines
        inner join orders on order_lines.order_id = orders.order_id
        where not order_lines.is_gift_card
    ),

    -- Each refund's lines, unnested from its JSON list (DuckDB's form; the
    -- Postgres run uses jsonb_array_elements).
    refund_lines as (
        select
            element ->> '$.order_line_id' as order_line_id,
            cast(element ->> '$.subtotal' as decimal(18, 4)) as subtotal,
            cast(element ->> '$.total_tax' as decimal(18, 4)) as total_tax
        from raw_sample_ecommerce.refunds
        cross join unnest(json_extract(refunds.refund_lines, '$[*]')) as lines(element)
    ),

    refunds as (
        select order_line_id, sum(subtotal - total_tax) as refunds_excl_vat_eur
        from refund_lines
        group by 1
    )

select
    sum(order_lines.net_sales_excl_vat_eur)
    - coalesce(sum(refunds.refunds_excl_vat_eur), 0) as total_net_sales_excl_vat
from order_lines
left join refunds on order_lines.order_line_id = refunds.order_line_id
```

On the data `dev_build.sh` generates (seed 42, scale 0.1, last day 2026-10-24)
September 2026 has 200 orders that went ahead, 485 sold lines, net sales before
refunds of 28,170.14, refunds of 2,405.51, and `total_net_sales_excl_vat` of
**25,764.63** EUR. The same total from `fct_orders_base__order_lines`, sum
`net_sales_excl_vat_eur` less sum `refunds_excl_vat_eur` where `is_sold_item`
and `order_created_date` in September, must match it on both warehouses.
Rerun on 26 October 2026 on the three-year history, the raw tables and the
duckdb marts agree on the sold lines and the total.

The same month splits the way the template's metric tree needs, each part
summed from the sold lines in the marts and, for the money, from the raw
lines with each step cast as the model does:

- Discounts of 827.16 are markdowns of 380.76 (list price less sale price)
  plus promotional discounts of 446.40 (codes and bundle deals), on gross
  sales of 28,997.30.
- Net sales splits by `customer_type` into 5,586.67 `new`, 15,149.67
  `returning` and 5,028.29 `unidentified`. The 200 orders hold 35 first
  orders and 165 with an identified customer.
- Refunds of sold items paid in September, on the day each was paid
  (`fct_orders_base__refund_lines` by `refund_created_date`), come to
  2,213.60. Over the whole history the refunds by the day paid equal the
  refunds on the order lines, 76,865.93, and the refunds on returns equal the
  refund lines with reason `return`, 71,446.97.
