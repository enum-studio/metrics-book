# The e-commerce template, designed from practice

This is what the e-commerce template's semantic layer holds and why: the
metric tree, every metric with its tier and direction, the definitions where
the market disagrees, the terms, the reports, and what the sample data and
the marts must add for them. It replaces the metric list the spec carried
over from the old planner (`docs/specs/2026-10-25-open-data-stack.md`, The
e-commerce template's metrics), which is kept there only as the trail of old
keys. Where the two differ, this file is right.

It rests on two research passes of 25 October 2026: how practitioners and
the products merchants pay for define e-commerce metrics (Common Thread
Collective, Shopify, Triple Whale, Polar, Northbeam, Peel, Lifetimely,
Daasity, Klaviyo, Admetrics), and how metric catalogs and semantic layers
structure them (Steep, Lightdash, Omni, Cube, Eppo, SOMA, ShopifyQL, Apache
Ossie). The memos with every source are in the build notes of that day; the
decisions below say which source each follows.

## What makes it the one to start from

1. **Two roots and a checked tree.** Expected contribution profit is the
   finance root, net sales the growth root, and every driver hangs under one
   of them in `semantic/metric_tree.yml`. Where an edge is arithmetic, `mb
   check` proves on sample data that the children rebuild the parent. No
   open project ships a machine-checked e-commerce tree.
2. **New and returning, everywhere.** Every profit-first framework starts by
   splitting revenue between first orders and repeat orders. Every order
   carries `customer_type`, and the acquisition metrics (aMER, CAC,
   first-order contribution, payback) are built on it.
3. **A contribution ladder that adds up.** Gross profit (CM1), contribution
   before marketing (CM2) and contribution profit (CM3), each the one above
   it plus or minus named amounts, with shipping revenue added and return
   costs taken off, and expected returns only while an order's return window
   is open, so a closed month shows what really happened.
4. **Lifetime value on fixed windows.** 90 and 365 days from the first
   order, in net sales and in gross profit, counting only cohorts that have
   finished the window; lifetime value to acquisition cost and payback match
   each cohort with the cost of its own month.
5. **Markdowns apart from promotions.** A fashion retailer needs full-price
   share, markdown depth and full-price sell-through; a merged "discounts"
   hides all three.
6. **Numbers that reconcile.** Net sales is the analyst's number; the
   template also carries what customers paid at checkout (Shopify's total
   sales, Triple Whale's order revenue), refunds on the day they were paid
   (the ledger), and gift cards sold (a liability, not a sale), each saying
   which tool's number it matches.
7. **Honest omnichannel.** Store and marketplace orders have no tracked
   visit and say so; marketplace buyers and most store buyers are not the
   shop's known customers, so new and repeat rates count identified
   customers and show the identified share beside them.
8. **Metadata an agent can act on.** Every metric has a tier, a direction
   and a roll-up as tags, the description's sections guide the agent,
   and golden queries (question, query, expected answer on sample data) test
   that an agent's answer is right.

## Definitions where the market disagrees

Each is stated in the metric's description, and the alternative goes in
`Watch out` or, where it is a metric of its own, `Use instead`.

| Question | The template's answer | Followed | The other answer |
|---|---|---|---|
| What is net sales? | Excl VAT and shipping; after markdowns, promotional discounts and refunds of sold items; gift cards, cancelled and test orders left out; refunds taken off the order's day | Shopify's net sales chain, with refunds on the order day for analysis | Shopify dates reversals to the day processed: `total_refunds_processed_excl_vat` gives that view |
| Where does gross sales start? | At list price, before markdowns | Retail math, so markdowns are visible | Shopify starts gross sales after the sale price |
| Is AOV before or after returns? | Before: net sales before refunds over orders | Shopify | After refunds, recent weeks read high until returns arrive |
| MER | Net sales over marketing spend | CTC, Northbeam | Triple Whale's MER, COS, ACoS and PNO are spend over revenue, the inverse |
| CAC | All marketing spend over new customers | CTC (CPA), Lifetimely | Triple Whale divides by new-customer orders, Northbeam by all orders, CTC's weighted CAC by all customers |
| ROAS | Last click by landing UTM; platform ROAS apart, from what each platform reports | Common practice, named | Platforms each count in their own window, and summed they claim more orders than happened |
| Who is a new customer? | An identified customer's first order that went ahead, ever | Shopify, Peel | Tools with a 30-day "new" window |
| Conversion rate | Sessions with a purchase over sessions | Shopify, GA4 | Orders over sessions mixes units and counts store orders that had no session |
| Lifetime value | Net sales or gross profit per new customer within 90 or 365 days of the first order | Polar, Triple Whale, Lifetimely, Daasity | A window the shop picks is not one metric |
| Contribution ladder labels | CM1 gross profit, CM2 before marketing, CM3 after marketing | Admetrics, Dema, Human | Polar puts marketing in CM2 |
| Payback period | The first month in which a cohort's cumulative gross profit per customer reaches its month's CAC, averaged over the cohorts that paid back, weighted by cohort size | The template's own | A simple mean of cohorts counts a ten-customer month like a thousand-customer one. Cohorts that have not paid back are left out, so recent months read short |
| Full-price sell-through | (full-price units sold less full-price units returned) over opening units plus units received | The template's own | Gross of returns reads high wherever returns are common; the template's sell-through rate is net too |
| Active customers | An order in the 365 days to the last day of the month the period ends in | The template's own | The lifecycle stage Active is narrower: last order within 180 days. Its count is smaller, and the two are never the same number |

## Metric metadata

Tags before every metric, besides `domain:`, `unit:` and the template's own:

| Tag | Values | Means |
|---|---|---|
| `tier:` | `north_star`, `driver`, `guardrail`, `diagnostic` | What a page leads with. Two north stars; drivers move them; guardrails must not break while they move; diagnostics explain |
| `direction:` | `higher_is_better`, `lower_is_better`, `in_band`, `neutral` | How a change is coloured and how an agent reads it |
| `rollup:` | `sum`, `last`, `first`, `average`, `median`, `ratio`, `distinct` | Whether a month is the sum of its days (`sum`) or something to recompute; `last` and `first` are snapshots |

A metric's `domain:` tag is its domain and its group inside it,
`domain:sales.orders`, and the catalog's tree shows each part as a level. The
dataset's own tag stays `domain:sales`, which the `sales_viewer` role reads.

Every metric's description follows the template in
`docs/standards/naming.md`: Definition, Question and Formula, then the optional
sections that have something to say. Definition says what the number is.
Question is what a person would ask. Formula gives the calculation and row
grain in words, even for a dbt column reference. Left out, Watch out and Use
instead say what is not counted, how the number misleads and what to read for
a nearby question.

The old keys stay findable through "Also called". Metrics are certified by
being in the template; a status tag waits for the catalog.

## The metric tree

`templates/ecommerce/semantic/metric_tree.yml`:

```yaml
month_dimension: dim_ecommerce_high_level__dates.calendar_date
roots: [total_expected_contribution_profit_excl_vat, total_net_sales_excl_vat]
edges:
  - parent: total_expected_contribution_profit_excl_vat
    operator: sum
    children:
      - {metric: total_expected_contribution_before_marketing_excl_vat}
      - {metric: total_marketing_spend_excl_vat, sign: -1}
  - parent: total_marketing_spend_excl_vat
    operator: product
    children: [{metric: customer_acquisition_cost_excl_vat}, {metric: number_of_new_customers}]
  - parent: number_of_orders
    operator: influences
    children: [{metric: number_of_sessions}, {metric: conversion_rate}, {metric: number_of_new_customers}, {metric: returning_customer_rate}]
```

- Operators: `sum` (children with `sign: 1` or `-1`), `product`, `ratio`
  (numerator then denominator), and `influences` (a driver with no formula).
- Arithmetic edges, which the check proves by month on the dev build:
  - CM3 = CM2 − marketing spend; CM2 = CM1 + shipping revenue − order
    costs − return costs − expected return losses; CM1 = net sales − cost of
    goods sold;
  - net sales = net sales before refunds − refunds; net sales before refunds
    = gross sales − discounts = number of orders × AOV; discounts =
    markdowns + promotional discounts; AOV = items per order × average sales
    price;
  - marketing spend = CAC × new customers; CM1 = gross margin rate × net
    sales and CM3 = expected contribution margin rate × net sales, product
    edges because a ratio edge into a rate would close a cycle under the roots
    (CM3 and net sales are its children, so no root could reach it).
- `influences` edges: sessions, conversion rate, new customers and returning
  customer rate on orders; aMER and payback on CM3; return rate and markdown
  rate on gross profit; out of stock and lost sales on net sales.
- The check: every node is a metric of the template; the graph has no cycle;
  every `north_star` is a root and every `driver` is reachable from one; each
  arithmetic edge rebuilds its parent for every month of the dev build to the
  cent for money and to 1e-6 for rates (months where a divisor is zero are
  skipped and counted).
- **`month_dimension`** names the date field, as `model.field`, that the check
  groups by month. The check takes the date fields that are primary keys of
  the models of the dataset a metric lives in. When a dataset has more than one
  (the marketing dataset has the dates dimension's `calendar_date` and the
  acquisition cohorts' `cohort_month_start_date`), it uses `month_dimension` if that is among them and otherwise
  fails naming the dataset and asking for one. The key is optional, in
  `metric_tree.schema.json`; the template sets it to
  `dim_ecommerce_high_level__dates.calendar_date`, the day every actual falls
  on. Stops being right when the check can read the dates a metric is cut by
  from the metric itself.

## The catalogue

116 metrics in eight datasets: the 106 below and the ten plan metrics (see
Plan metrics). Status: **keep** as built, **changed** in
definition or name (old key in Definition as "Also called ..."), **new**. Tier N north star, D
driver, G guardrail, X diagnostic. Direction ↑ higher is better, ↓ lower, ~
in band, · neutral.

### `ecommerce_sales`: the revenue bridge

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `total_net_sales_excl_vat` | N | ↑ | sum | net sales before refunds − refunds of sold items | keep |
| `total_gross_sales_excl_vat` | X | ↑ | sum | units × list price, sold items | keep |
| `total_markdowns_excl_vat` | X | ↓ | sum | units × (list price − sale price) | new |
| `total_promotional_discounts_excl_vat` | X | ↓ | sum | discount codes and bundle deals | new |
| `total_discounts_excl_vat` | X | ↓ | sum | markdowns + promotional discounts | keep |
| `total_net_sales_before_refunds_excl_vat` | X | ↑ | sum | gross sales − discounts | new |
| `total_refunds_excl_vat` | G | ↓ | sum | refunds of sold items, on the order's day | keep |
| `total_refunds_processed_excl_vat` | X | ↓ | sum | the same refunds on the day they were paid, for the ledger | new |
| `number_of_orders` | D | ↑ | sum | orders that went ahead | keep |
| `average_order_value_excl_vat` | D | ↑ | ratio | net sales before refunds / orders | changed |
| `average_number_of_items_per_order` | D | ↑ | ratio | units / orders | keep |
| `average_sales_price_excl_vat` | X | ↑ | ratio | net sales before refunds / units | changed |
| `discount_rate` | G | ↓ | ratio | discounts / gross sales | keep |
| `markdown_rate` | X | ↓ | ratio | markdowns / gross sales | new |
| `share_of_net_sales_at_full_price` | D | ↑ | ratio | net sales before refunds of lines sold with no markdown / all | new |
| `average_markdown_depth` | X | ~ | ratio | markdowns / gross sales of marked-down units | new |
| `share_of_orders_with_discount_code` | X | ↓ | ratio | orders with a code / orders | new |
| `share_of_total_net_sales_excl_vat` | X | · | ratio | part of the query's grand total | keep |
| `total_new_customer_net_sales_excl_vat` | D | ↑ | sum | net sales of first orders | new |
| `share_of_net_sales_from_returning_customers` | D | ~ | ratio | net sales of returning customers' orders / net sales | new |
| `total_order_value_incl_vat` | X | ↑ | sum | what customers paid at checkout: items after discounts, shipping and VAT, before refunds (Shopify total sales, Triple Whale order revenue) | new |
| `total_gift_card_sales_excl_vat` | X | · | sum | gift cards sold, a liability kept out of net sales | new |

### `ecommerce_profit`: the contribution ladder

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `total_cost_of_goods_sold_excl_vat` | X | ↓ | sum | cost of the units customers kept | keep |
| `total_net_sales_on_order_lines_excl_vat` | X | ↑ | sum | sold order-line sales after discounts and refunds in the Profit dataset | new |
| `total_gross_profit_excl_vat` (CM1) | D | ↑ | sum | net sales − cost of goods sold | keep |
| `gross_margin_rate` | D | ↑ | ratio | gross profit / net sales on order lines | keep |
| `total_shipping_revenue_excl_vat` | X | ↑ | sum | shipping customers paid − shipping refunded | new |
| `total_order_costs_excl_vat` | X | ↓ | sum | carrier, packaging and payment fees | keep |
| `average_order_costs_per_order_excl_vat` | G | ↓ | ratio | order costs / orders | keep |
| `payment_fee_rate` | X | ↓ | ratio | payment fees / order value incl VAT | new |
| `total_return_costs_excl_vat` | X | ↓ | sum | return shipping and handling, on the order's day | new |
| `total_expected_returns_excl_vat` | X | ↓ | sum | net sales still expected back, only while the return window is open | changed |
| `total_expected_return_losses_excl_vat` | X | ↓ | sum | expected returns less the cost of the goods coming back | new |
| `total_expected_contribution_before_marketing_excl_vat` (CM2) | D | ↑ | sum | CM1 + shipping revenue − order costs − return costs − expected return losses | changed |
| `total_expected_contribution_profit_excl_vat` (CM3) | N | ↑ | sum | CM2 − marketing spend | changed |
| `expected_contribution_margin_rate` | D | ↑ | ratio | CM3 / net sales | keep |
| `average_expected_contribution_profit_per_order_excl_vat` | X | ↑ | ratio | CM3 / orders | keep |
| `total_first_order_contribution_profit_excl_vat` | D | ↑ | sum | CM2 of first orders − marketing spend (CTC's first-order profit) | new |
| `first_order_contribution_to_acquisition_cost_ratio` | G | ↑ | ratio | CM2 of first orders per new customer / CAC; 1 is break-even on the first order | new |
| `share_of_net_sales_with_cost_recorded` | G | ↑ | ratio | net sales of lines with a unit cost / net sales | new |

### `ecommerce_customers`: retention and lifetime value

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `number_of_new_customers` | D | ↑ | sum | identified customers whose first order fell in the period | keep |
| `number_of_ordering_customers` | X | ↑ | distinct | identified customers with an order | keep |
| `number_of_returning_customers` | X | ↑ | distinct | ordering customers − new customers | keep |
| `returning_customer_rate` | D | ↑ | ratio | returning / ordering customers | keep |
| `average_number_of_orders_per_customer` | X | ↑ | ratio | orders of identified customers / ordering customers | keep |
| `repeat_purchase_rate_within_90_days` | D | ↑ | ratio | new customers with a second order within 90 days / new customers, cohorts that finished 90 days | changed |
| `repeat_purchase_rate_within_365_days` | G | ↑ | ratio | the same within 365 days | new |
| `median_days_to_second_order` | X | ↓ | median | days from first to second order | new |
| `cohort_retention_rate` | D | ↑ | ratio | cohort customers ordering in month N / cohort size (`number_of_cohort_customers`, summed over the months that have finished), cohorts that reached N | changed |
| `cohort_net_sales_retention_rate` | X | ↑ | ratio | a cohort's net sales in month N / in month 0 | new |
| `average_90_day_net_sales_per_new_customer_excl_vat` | D | ↑ | ratio | net sales within 90 days of the first order / new customers, finished cohorts | new |
| `average_365_day_net_sales_per_new_customer_excl_vat` | X | ↑ | ratio | the same within 365 days | new |
| `average_365_day_gross_profit_per_new_customer_excl_vat` | D | ↑ | ratio | gross profit within 365 days / new customers, finished cohorts | changed |
| `number_of_active_customers` | G | ↑ | last | identified customers with an order in the 365 days to the period's last day | changed |
| `share_of_orders_with_identified_customer` | G | ↑ | ratio | orders with a known customer / orders | new |

### `ecommerce_marketing`: acquisition efficiency

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `total_marketing_spend_excl_vat` | D | ~ | sum | all marketing spend | keep |
| `marketing_efficiency_ratio` | D | ↑ | ratio | net sales / marketing spend (MER) | keep |
| `acquisition_marketing_efficiency_ratio` | D | ↑ | ratio | new-customer net sales / marketing spend (aMER) | new |
| `customer_acquisition_cost_excl_vat` | D | ↓ | ratio | marketing spend / new customers (CAC, nCAC) | keep |
| `customer_lifetime_value_to_acquisition_cost_ratio` | G | ↑ | ratio | a cohort's 365-day gross profit per customer / the CAC of its acquisition month | changed |
| `acquisition_cost_payback_period_in_months` | G | ↓ | average | months until a cohort's cumulative gross profit per customer passes its month's CAC, averaged over the cohorts that paid back, weighted by size | new |
| `return_on_ad_spend` | X | ↑ | ratio | last-click net sales / paid ad spend (ROAS) | keep |
| `profit_on_ad_spend` | X | ↑ | ratio | last-click contribution before marketing / paid ad spend (POAS) | keep |
| `platform_return_on_ad_spend` | X | ↑ | ratio | revenue the platforms report / their spend | new |
| `platform_over_attribution_ratio` | G | ↓ | ratio | conversions the platforms report / orders last-clicked to them | new |
| `average_cost_per_click_excl_vat` | X | ↓ | ratio | spend / clicks (CPC) | new |
| `click_through_rate` | X | ↑ | ratio | clicks / impressions (CTR) | new |
| `cost_per_thousand_impressions_excl_vat` | X | ↓ | ratio | spend / impressions × 1,000 (CPM) | new |

### `ecommerce_site`: traffic and the funnel

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `number_of_sessions` | D | ↑ | sum | tracked web and app sessions | keep, moved |
| `conversion_rate` | D | ↑ | ratio | sessions with a purchase / sessions | changed |
| `add_to_cart_rate` | X | ↑ | ratio | sessions with an add to cart / sessions | keep, moved |
| `reached_checkout_rate` | X | ↑ | ratio | sessions that started checkout / sessions | new |
| `checkout_completion_rate` | X | ↑ | ratio | sessions with a purchase / sessions that started checkout | changed (was `checkout_conversion_rate`) |
| `cart_abandonment_rate` | G | ↓ | ratio | 1 − sessions with a purchase / sessions with an add to cart | new |
| `average_net_sales_per_session_excl_vat` | D | ↑ | ratio | web and app net sales before refunds / sessions | new |
| `engagement_rate` | X | ↑ | ratio | engaged sessions / sessions | new |
| `number_of_store_visits` | X | ↑ | sum | visitors counted at store doors | new |
| `store_conversion_rate` | X | ↑ | ratio | store orders / store visits | new |

### `ecommerce_inventory`: stock and sell-through

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `latest_total_stock_value_at_cost_excl_vat` | D | ~ | last | stock at cost on the period's last day | keep |
| `latest_number_of_units_on_hand` | X | ~ | last | units on hand on the last day | keep |
| `opening_number_of_units_on_hand` | X | ~ | first | units on hand on the first day | keep |
| `number_of_units_received` | X | · | sum | units received | keep |
| `average_number_of_units_sold_per_week` | X | ↑ | average | units sold in the last 28 days / 4, on the last day | keep |
| `sell_through_rate` | D | ↑ | ratio | (units sold − returned) / (opening + received) | keep |
| `full_price_sell_through_rate` | D | ↑ | ratio | (full-price units sold − full-price units returned) / (opening + received), net of returns like the rate above | new |
| `latest_weeks_of_stock_cover` | G | ~ | last | units on hand / weekly units sold | keep |
| `latest_total_dead_stock_value_at_cost_excl_vat` | G | ↓ | last | stock at cost of variants that did not sell for 90 days | keep |
| `latest_share_of_variants_out_of_stock` | G | ↓ | last | variants for sale with none on hand / variants for sale | keep |
| `number_of_variant_days_out_of_stock` | X | ↓ | sum | days a variant for sale had none on hand | new |
| `total_estimated_lost_net_sales_excl_vat` | G | ↓ | sum | out-of-stock days × the variant's daily units before the stock-out × its average net price | new |
| `gross_margin_return_on_inventory` | D | ↑ | ratio | gross profit / average stock at cost (GMROI) | keep |
| `inventory_turnover_ratio` | X | ↑ | ratio | cost of goods sold / average stock at cost | keep |

### `ecommerce_returns`

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `return_rate_items` | G | ↓ | ratio | units returned / units sold | keep |
| `return_rate_value` | G | ↓ | ratio | refunded value of returned units / net sales before refunds | changed |
| `size_return_rate_items` | X | ↓ | ratio | units returned too small or too large / units sold | new |
| `expected_return_rate_value` | X | ↓ | ratio | expected returns / net sales | keep |
| `cancellation_rate` | G | ↓ | ratio | cancelled / all orders | keep |
| `share_of_returns_exchanged` | X | ↑ | ratio | returns resolved as an exchange / returns received | new |
| `median_time_to_refund_in_days` | G | ↓ | median | return received to refund paid | new |

### `ecommerce_operations` (was `ecommerce_service`)

| Metric | Tier | Dir | Rollup | Definition | Status |
|---|---|---|---|---|---|
| `median_time_to_ship_in_hours` | D | ↓ | median | order placed to first shipment | keep |
| `median_time_to_deliver_in_days` | X | ↓ | median | order placed to delivery | new |
| `on_time_delivery_rate` | G | ↑ | ratio | delivered by the promised date / delivered | keep |
| `late_delivery_rate` | X | ↓ | ratio | delivered after the promised date / delivered; ranks the worst cities first on the deliveries page | new |
| `failed_delivery_rate` | G | ↓ | ratio | shipments that failed / shipments | new |
| `complaint_rate` | G | ↓ | ratio | complaints / orders (contact rate, problems only) | keep |
| `median_time_to_first_response_in_hours` | X | ↓ | median | complaint opened to first reply | new |
| `median_time_to_resolve_complaint_in_hours` | X | ↓ | median | complaint opened to resolved | new |

### Plan metrics

Five plans, each in the dataset of the metric it plans, with a variance beside
it. Tier X, `rollup:sum` for a plan and `ratio` for a variance. A variance is
actual minus plan over plan, so a positive number is ahead of plan. The
profit variance divides by the size of the plan (`abs`), so a planned loss
does not flip the sign. Marketing spend and its variance are `in_band`:
above budget is neither good nor bad.

| Dataset | Plan | Variance |
|---|---|---|
| `ecommerce_sales` | `plan_total_net_sales_excl_vat` | `plan_variance_of_total_net_sales_excl_vat` |
| `ecommerce_sales` | `plan_number_of_orders` | `plan_variance_of_number_of_orders` |
| `ecommerce_profit` | `plan_total_expected_contribution_profit_excl_vat` | `plan_variance_of_total_expected_contribution_profit_excl_vat` |
| `ecommerce_marketing` | `plan_total_marketing_spend_excl_vat` | `plan_variance_of_total_marketing_spend_excl_vat` |
| `ecommerce_customers` | `plan_number_of_new_customers` | `plan_variance_of_number_of_new_customers` |

**A variance is named `plan_variance_of_<metric>`, not `<metric>_against_plan`.**
The suffix put a qualifier after `_excl_vat` and hid the count prefix's unit,
so it broke the qualifier order of `docs/standards/naming.md`. The standard now
lists `plan_<metric>` and `plan_variance_of_<metric>`. Stops being right when
the standard's qualifier order changes.

Dropped: `average_discount_per_order_excl_vat` (the discount chain and
discount penetration say it better). Moved to `ecommerce_site`: sessions and
the funnel rates, from marketing.

## Terms

Dimensions tagged `term`, beside the ones the marts carry today:

| Term | Dimension | Values |
|---|---|---|
| Customer type | `customer_type` on orders, order lines and order line profits | `new` (an identified customer's first order), `returning`, `unidentified` (no known customer: marketplace and most store orders) |
| Channel | `channel` | today's seven marketing channels, plus `no_tracked_visit` for store and marketplace orders (today they show as empty) |
| Full-price item | `is_full_price_item` on order lines | sold with no markdown (a code may still apply) |
| Active customer | `is_active_customer` on customer months (replaces Recent customer) | an order in the 365 days to the month's end. Not the lifecycle stage `active`, which is a last order within 180 days |
| Lifecycle stage | `lifecycle_stage` on customer lifetimes, as of the build's last day | the first that holds: `new` (first order within 90 days), `active` (last order within 180 days), `at_risk` (last order 181 to 365 days ago), `lapsed` (over 365). Within N days includes day N |
| RFM segment | `rfm_segment` on customer lifetimes, as of the build's last day | recency (days since the last order) and value (lifetime net sales after refunds) scored 1 to 3 by tertile of identified customers, ties sharing a score (`ceil(3 * cume_dist)`); frequency by lifetime orders that went ahead: F1 one, F2 two, F3 three or more, because most customers order once and a tertile cannot split them. `champions` (R3 F3), `loyal` (R2 F3), `potential_loyal` (R3 F2), `recent` (R3 F1), `needs_attention` (R2 F1 or F2), `at_risk` (R1 F2 or F3), `inactive` (R1 F1). The value score is a column of its own; no segment uses it |
| ABC grade | `abc_grade` on variant grades, by the 365 days to the build's last day | `a` (the variants making the top 80% of net sales), `b` (the next 15%), `c` (the rest, and variants with no sales). The grade relates to variant days alone, so it splits stock and sell-through and cannot split net sales |
| Return resolution | `return_resolution` on returns | `refund`, `exchange`, `store_credit` |

Term files, for concepts with no field: **Cohort**, **Contribution margin
ladder** (CM1 to CM3 here, and how Polar and others label them),
**Expected returns** (the return window, expected versus realised, why a
closed month stops moving), **Attribution** (last click by landing UTM,
platform-reported, blended MER, and why they disagree).

## Golden queries and targets

- **Golden queries**: `semantic/golden_queries/<dataset>.yml`, each entry a
  question in a business user's words, the dataset, the AQL, and the answer
  on the dev build (seed 42, scale 0.1, last day 2026-10-24). At least one
  per north star and driver, and one per definition in the table above
  (AOV before refunds, MER direction, conversion by sessions). The template
  check runs every query and compares; Phase 9's skill evals ask an agent the
  questions. They are the template's tests and are not installed into a project
  (`docs/decisions/templates.md`): their answers are numbers from this sample.
- **Targets**: plans are data, not metadata (Steep's model). The sample
  source carries a monthly `budget` for net sales, orders, contribution
  profit, marketing spend and new customers; the marts serve it as
  `fct_planning_base__targets` (`metric_name`, `series`, `month_start_date`,
  `target_value`) with an AML model. The plan metrics read the daily targets
  (`fct_planning_base__daily_targets`), so any run of days gets the plan of
  exactly those days, and the flash report shows actual against plan.
  - **Phasing.** A month's budget is spread evenly over its days at
    decimal(18,4): each day gets the month over its days, cut to 4 decimals and
    never rounded up, and the month's last day takes the remainder, so the days
    add up to the month exactly. Even phasing is a simplification; a shop with
    its own phasing supplies one row per metric and day in its place.
  - **Only days in the dates dimension.** Each plan metric ends in
    `where(dim_ecommerce_high_level__dates.calendar_date is not null)`, so with
    no dates chosen the plan stops at the last day with data and does not run
    to the end of the budget year. It is in the metric because a base package
    may not read `dim_ecommerce_high_level__dates`, so the mart cannot keep only
    those days itself.
  - **Names.** A plan is `plan_<metric>` and its variance
    `plan_variance_of_<metric>` (Plan metrics, above).
  - A shop replaces the sample budget with its own sheet.

## Reports

Eight Data Apps, each in a folder of its own under `semantic/apps/` with its
`_meta.yaml`, in the look of the sales overview built in Phase 3. Each leads
with its tier `north_star` and `driver` metrics, at most 15 tiles, every tile
against last year and, where a target exists, plan.

| Folder | Report | What it shows |
|---|---|---|
| `executive/` | Executive flash | north stars and drivers, this period against last year and plan; net sales and contribution profit by month, against a year earlier or the month before; net sales year to date against plan, or the trailing 3 months against a year earlier; new against returning net sales; net sales by channel. It replaces the sales overview and keeps its period comparison |
| `executive/` | Profit | the profit and loss statement, each line against a year earlier, opening as an overview whose groups unfold downward, with bands and margin rows, by total, quarter or month, and in total against a year earlier or any period the reader picks; the ladder from gross sales to CM3 as a waterfall; the ladder by month; first-order contribution against CAC; margin by category |
| `acquisition/` | Acquisition | spend by platform and month, a platform hidden or shown alone from the legend; MER, aMER and CAC by month, a range of months brushed on the chart narrowing the platform and campaign tables; by channel and campaign: spend, last-click and platform ROAS, over-attribution; CPC, CTR, CPM; payback and lifetime value to CAC by acquisition month |
| `customers/` | Retention | new and returning customers by month, as counts or indexed to the first month; repeat within 90 days by cohort; the cohort grid of customers and of net sales; 90 and 365-day value by cohort; customers by lifecycle stage and RFM segment |
| `products/` | Merchandising | net sales by category and brand, a picked category narrowing the monthly charts and brands, the top 5 or 10 brands with the rest as Others; full-price share, markdown rate and depth, discount penetration; ABC grades; return and size-return rate by category and product |
| `products/` | Inventory | stock value, weeks of cover, out of stock, lost sales, dead stock, GMROI, turnover, sell-through and full-price sell-through by category, one of them drawn as bars the reader picks |
| `site/` | Site funnel | sessions to add to cart to checkout to purchase, whole or split by channel or device; net sales per session; engagement; store visits and store conversion |
| `operations/` | Operations and returns | by month with one crosshair across the four charts, a month's late orders listed on a click; time to ship and deliver, on-time and failed deliveries, contact rate, first response and resolution, time to refund, exchanges, return costs |

How the reports draw things is in `docs/decisions/reports.md`. What they say
about the numbers:

- **A change on an amount that can be negative is the difference over the
  absolute value of last year's.** Contribution profit, contribution before
  marketing, profit per order, first-order contribution and its ratio to
  acquisition cost use `safe_divide(m - last_year, abs(last_year))`, so a deeper loss reads as a fall
  and a smaller one as a rise. Plain `m / last_year - 1` would turn a loss that
  doubled into +100%. Other tiles use `safe_divide(m, last_year) - 1`, and a rate
  changes in points.
- **Cohort tiles and grids have their own first-order month control and ignore
  the order dates.** A cohort is a first-order month, so the order-date control
  cannot cut it. Both Acquisition and Retention map a second filter, "First-order
  month", onto the cohort queries only, and the order-date control onto the rest.
- **Every date preset counts back from the newest day loaded, not from the
  browser's clock.** Each report first asks `max()` of its actual date field
  (`actual_calendar_date`, since the date spine also runs over plan days),
  alone, then runs the rest from that day, and a chip names it ("Data through 24 Oct
  2026"). Last 12 months is the twelve calendar months to that day, year to
  date ends on it, and last month is the last whole month. A range is cut at
  that day, so empty days are never set against full days a year earlier. A
  newest day after yesterday is still loading, so the presets stop at
  yesterday.
- **The cohort control defaults to the latest 12 cohorts that have finished
  365 days by the newest day loaded** (presets: latest 12 and latest 24
  finished). The newest default cohort is the month that ended a year before
  that day, so with data through 24 October 2026 the range is October 2024 to
  September 2025. The metrics themselves count only cohorts that have finished
  the window in the data (`has_finished_365_days`, `has_finished_month`), so a
  cohort is never a number from a part of a year.
- **`number_of_cohort_customers` is the cohort's size, the same on every month
  row of the cohort.** The retention measures sum it only over months that have
  finished (`has_finished_month`), so month N counts the cohorts that have been
  through it and a later cohort never pulls the rate down. The month still
  running is left out of every grid.
- **Inventory has no north star, so sell-through leads.** Inventory leads with
  `sell_through_rate`, a driver, and tints that tile as the flash tints a north
  star. The rule "leads with its north star" holds where the domain has one.
- **Active customers (365 days) is a wider group than the Active lifecycle
  stage**, and the Retention page says so beside the tile.
- **Others is a governed query, not the rest of a sum.** Merchandising draws the
  top brands from the full list and asks net sales and full-price share for every
  other brand with `is_not` on those names, so the two rows add up to the
  category total. anfra's `top()` ignores the input filters, and the governed
  share is measured against the filtered rows only, so neither fits.
- **The funnel splits by channel and device, not by country.** The sessions mart
  has no country, so a country split would need a new column in the sample data
  and the mart first.
- **A list of orders is the rows behind a rate.** Operations lists a month's
  orders delivered late with the same filters as `on_time_delivery_rate`, so the
  list's length is delivered orders less those on time: 14 for April 2026 in the
  sample.

## What the sample data adds

In `docs/design/sample_data.md`, deterministic like the rest:

- **orders**: `location_id` (`loc_cph`, `loc_aar`, `loc_sto`) on store
  orders, null otherwise; `customer_id` null on every marketplace order (the
  marketplace owns the buyer) and on 40% of store orders.
- **web_sessions**: `sessions_with_purchase` (equal to the web and app
  orders of that day and channel, spread over devices) and
  `engaged_sessions`.
- **returns**: `resolution` (`refund` about 80%, `exchange` 12%,
  `store_credit` 8%; only a refund makes a refund row), `return_shipping_cost`
  and `handling_cost` (excl VAT; none for a rejected return).
- **ad_spend**: `platform_conversions` and `platform_conversion_value` (excl
  VAT, as the shop's pixel sends it), above the orders last-clicked to the
  campaign by a platform's own factor: Meta and TikTok 1.4 to 1.9, Google 1.1
  to 1.3, email 1.0, affiliate 1.05.
- **complaints**: `first_response_at`.
- **store_visits** (new): `date`, `location_id`, `visits`, with store
  conversion around 20%, peaking on Saturdays.
- **budget** (new): `month_start_date`, `metric`, `value` for whole calendar
  years, 2025 and 2026 at the default end date, last year's month times 1.12
  with noise, for the five planned metrics.
- Patterns to find, beside today's: Meta's over-attribution rising after a
  tracking change on 1 November 2025; exchanges peaking with the footwear size
  returns.

## What the marts add

- **orders_base**: on order lines `markdowns_excl_vat_eur`,
  `promotional_discounts_excl_vat_eur` (together today's discounts),
  `is_full_price_item`, `customer_type`; on orders `customer_type`,
  `is_identified_customer`, `location_id`, `shipping_revenue_excl_vat_eur`,
  `time_to_deliver_in_days`, `is_failed_delivery`, `channel` with
  `no_tracked_visit`; on returns `return_resolution`, `return_costs_excl_vat_eur`,
  `refunded_excl_vat_eur`, `time_to_refund_in_days`; on refund lines the
  refund's own date; customer months `is_active_customer`.
- **New base packages**: `stores_base` (`fct_stores_base__daily_store_visits`)
  and `planning_base` (`fct_planning_base__targets`,
  `fct_planning_base__daily_targets`).
- **marketing_base, web_analytics_base, service_base**: the new columns
  above, and `time_to_first_response_in_hours`, `time_to_resolve_in_hours`.
- **ecommerce_high_level**:
  - order line profits gain `customer_type`, `is_first_order`,
    `is_return_window_open` (ordered within 60 days of the build's last
    day; expected returns only then), `expected_return_losses_excl_vat_eur`
    and `has_cost_recorded`;
  - daily campaign results gain the platform columns;
  - variant days gain `full_price_units_sold`,
    `estimated_lost_net_sales_excl_vat_eur`; `abc_grade` is on
    `dim_ecommerce_high_level__variant_grades`;
  - `fct_ecommerce_high_level__customer_lifetimes`: one row per identified
    customer with first and second order, acquisition channel and first
    category, net sales, gross profit and orders within 90 and 365 days,
    whether each window is finished, lifecycle stage and RFM segment;
  - `fct_ecommerce_high_level__acquisition_cohorts`: one row per first-order
    month with its new customers, marketing spend, CAC, 90 and 365-day
    values per customer, months to payback and whether the year is finished;
  - `fct_ecommerce_high_level__cohort_months`: cohort by months since first
    order, with customers ordering, net sales and cumulative gross profit per
    customer.

Every model keeps the standards of `docs/standards/` and its unit tests, and
the reconciliation in `docs/design/ecommerce_marts.md` is rerun for the new
data.

## Left out on purpose

- Predicted lifetime value and churn risk: a model, not a metric; a later
  dbt package.
- Creative and ad-level analysis: needs ad-level data the template does not
  have.
- Benchmark numbers ("conversion should be 2 to 3%"): every source is a
  vendor blog.
- Subscriptions: the sample shop sells none; a subscription template is its
  own.
