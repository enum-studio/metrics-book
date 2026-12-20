# sample_ecommerce

Sample data for the e-commerce template: three years of an omnichannel
fashion and home retailer selling in Denmark, Sweden, Germany and the
Netherlands, online and in its stores, in EUR. The store opened on the first
day and grows into the curve over 120 days, so the last two years, the ones
reports read, have a mature repeat base. The contract it keeps, column by
column, is `docs/design/sample_data.md`.

## System

None. The source generates every row in-process from `random.Random`
instances seeded with `seed`, so the same `(seed, scale, end_date)` gives the
same rows in the same order. It makes no network call and reads the clock
only to resolve a missing `end_date`.

## Auth

None. There are no secrets.

## Arguments

| Argument | Default | Meaning |
|---|---|---|
| `seed` | `42` | Seeds every generator. |
| `scale` | `1.0` | Multiplies orders and customers, and what follows from them: lines, refunds, returns, fulfillments, complaints. Spend and session counts scale with them, and so does the stock: units on hand and received follow the sales, and a small run stocks fewer variants. Products, variants, campaigns and the session grid keep their size. |
| `end_date` | yesterday in UTC | ISO date of the last day; the history is the 1,095 days up to and including it. |

In a container they come from `SOURCES__SAMPLE_ECOMMERCE__SEED`,
`SOURCES__SAMPLE_ECOMMERCE__SCALE` and `SOURCES__SAMPLE_ECOMMERCE__END_DATE`.

## Resources and their grain

Every resource is `write_disposition="replace"`, with its primary key, money
as `decimal(18, 4)`, exchange rates as `decimal(18, 6)`, timestamps in UTC
and dates as `date`.

| Resource | One row per | Primary key | Rows at scale 1 |
|---|---|---|---|
| `customers` | customer | `customer_id` | 27,300 |
| `products` | product | `product_id` | 400 |
| `variants` | size and colour of a product | `variant_id` | 2,300 |
| `orders` | order; its codes in the JSON column `discount_codes` | `order_id` | 85,300 |
| `order_lines` | variant on an order | `order_line_id` | 213,000 |
| `refunds` | refund; its lines in the JSON column `refund_lines` | `refund_id` | 10,700 |
| `returns` | order line sent back | `return_id` | 17,000 |
| `fulfillments` | parcel shipped | `fulfillment_id` | 72,300 |
| `ad_spend` | day, platform and campaign | `date`, `platform`, `campaign_id` | 21,900 |
| `web_sessions` | day, channel and device | `date`, `channel`, `device` | 22,995 |
| `inventory_snapshots` | Monday, variant and warehouse | `snapshot_date`, `variant_id`, `warehouse_id` | 358,000 |
| `stock_receipts` | delivery from a supplier | `receipt_id` | 9,400 |
| `complaints` | customer service case | `complaint_id` | 1,800 |
| `store_visits` | day and store | `date`, `location_id` | 3,285 |
| `budget` | month and planned metric | `month_start_date`, `metric` | 120 |
| `rates` | weekday and currency, the exchange rate against EUR | `date`, `currency` | 3,935 |

## Personal data

The one personal column is `customers.email`, invented as
`customer_<n>@example.com`. The dbt source tags it
`meta: {policy_tags: [pii]}`, so the sample shows masking.

## Schedule

Whenever, and at least daily to keep the sample current. Each run
regenerates the whole history up to yesterday and replaces every table, so
the raw tables hold exactly that run's history.

## Known quirks

- Dates move with `end_date`. Each pattern sits at a fixed offset from it, so
  a run on another day is another history. That is why the sample replaces
  its tables where a real source merges: a merge never deletes, so the rows of
  an earlier day's history would stay behind.
- The source sets `max_table_nesting=0`, so a list inside a row loads as one
  JSON column on that row, never as a child table. dlt writes each amount in
  it as a decimal string, so it keeps its four decimals; dbt staging unnests
  the lists and casts the amounts.
- A source's resources can be read once. To read rows and then load them,
  call `source()` twice.
- A `free_shipping` code's amount is the shipping it waived. `total_discounts`
  covers the lines only, so it is the sum of `order_lines.total_discount`.
- Store orders have no fulfillments; store and marketplace orders have no
  landing UTM. Email and affiliate orders carry the newsletter's or the
  affiliate network's campaign id, since both have rows in `ad_spend`.
- Paid spend is `google_ads`, `meta_ads` and `tiktok_ads`, and it follows the
  season more steeply than orders: a customer costs more at the peak. Email
  spend is the newsletter tool's fee; affiliate spend is the commission on
  affiliate orders. All of it comes to about a fifth of net sales.
- The budget plans every metric, new customers too, at the same month a year
  earlier times 1.12: a year before the plan the store is past its launch. It
  covers whole calendar years, from 1 January of the year before the last
  day's year to 31 December of the last day's year.
- Marketplace orders and about 40% of store orders have no `customer_id`,
  though a customer record exists for each buyer.
- Only a received return resolved as `refund` has a refund; an exchange or
  store credit leaves the order `paid`.
- Test orders come from four staff customers and never ship. Cancelled orders
  are voided within a day and never ship.
- Gift card lines carry the shipping country's VAT rate like any other line,
  and gift cards have no stock.
- Stock follows the scale: each variant and warehouse is topped up to 20 weeks
  of its own sales, so weeks of cover, sell-through, dead stock and turnover
  read in the same band at scale 0.1 and 1 (`tests/test_sample_ecommerce_inventory.py`).
  Some restocks of a variant that has sold out are late, so a few variants are
  out of stock at month ends. The best seller's stock-out is 21 days at scale 1.
  At a small scale it can start up to a week earlier, because a quiet week at
  low volume runs the stock out sooner: 28 days at the dev build's 0.1.
- Returns do not go back on stock: units on hand move only with sales and
  receipts, so a Monday's count less the week's sales plus its receipts is
  the next Monday's count. Sales here are the lines of orders that are
  neither test nor cancelled, less lines refunded as `cancellation`; online
  orders sell from `wh_cph`, store orders from `wh_stores`.
