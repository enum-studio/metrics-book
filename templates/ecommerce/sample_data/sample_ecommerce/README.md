# sample_ecommerce

Sample data for the e-commerce template: three years of an omnichannel
fashion and home retailer selling in Denmark, Sweden, Germany and the
Netherlands, online and in its stores, in EUR. The store opened before the
first day, so every year of the history has a mature repeat base. The
contract it keeps, column by column, is `docs/design/sample_data.md`.

## System

None. The source generates every row in-process from `random.Random`
instances seeded with `seed`, so the same `(seed, scale, end_date)` gives the
same rows in the same order. Each day's rows come from generators seeded with
the seed, the area and that date, so a day reads the same whatever the
`end_date` (see "Closed days" below). It makes no network call and reads the
clock only to resolve a missing `end_date`.

## Auth

None. There are no secrets.

## Arguments

| Argument | Default | Meaning |
|---|---|---|
| `seed` | `42` | Seeds every generator. |
| `scale` | `1.0` | Above 0 and at most 10, since an order's number holds 9,999 orders a day. Multiplies orders and customers, and what follows from them: lines, refunds, returns, fulfillments, complaints. Spend and session counts scale with them, and so does the stock: units on hand and received follow the sales, and a small run stocks fewer variants. Products, variants, campaigns and the session grid keep their size. |
| `end_date` | yesterday in UTC | ISO date of the last day; the history is the 1,095 days up to and including it. |

In a container they come from `SOURCES__SAMPLE_ECOMMERCE__SEED`,
`SOURCES__SAMPLE_ECOMMERCE__SCALE` and `SOURCES__SAMPLE_ECOMMERCE__END_DATE`.

## Resources and their grain

Every resource is `write_disposition="replace"`, with its primary key, money
as `decimal(18, 4)`, exchange rates as `decimal(18, 6)`, timestamps in UTC
and dates as `date`.

| Resource | One row per | Primary key | Rows at scale 1 |
|---|---|---|---|
| `customers` | customer | `customer_id` | 27,700 |
| `products` | product | `product_id` | 400 |
| `variants` | size and colour of a product | `variant_id` | 2,300 |
| `orders` | order; its codes in the JSON column `discount_codes` | `order_id` | 84,000 |
| `order_lines` | variant on an order | `order_line_id` | 209,000 |
| `refunds` | refund; its lines in the JSON column `refund_lines` | `refund_id` | 10,500 |
| `returns` | order line sent back | `return_id` | 16,700 |
| `fulfillments` | parcel shipped | `fulfillment_id` | 71,400 |
| `ad_spend` | day, platform and campaign | `date`, `platform`, `campaign_id` | 21,900 |
| `web_sessions` | day, channel and device | `date`, `channel`, `device` | 22,995 |
| `inventory_snapshots` | Monday, variant and warehouse | `snapshot_date`, `variant_id`, `warehouse_id` | 341,000 |
| `stock_receipts` | delivery from a supplier | `receipt_id` | 9,600 |
| `complaints` | customer service case | `complaint_id` | 1,800 |
| `store_visits` | day and store | `date`, `location_id` | 3,285 |
| `budget` | month and planned metric | `month_start_date`, `metric` | 120 |
| `rates` | weekday and currency, the exchange rate against EUR | `date`, `currency` | 3,935 |

## Personal data

The one personal column is `customers.email`, invented as
`customer_<n>@example.com`. The dbt source tags it
`meta: {policy_tags: [pii]}`, so the sample shows masking.

## Schedule

Whenever, and at least daily to keep the sample current. Each run makes the
1,095 days up to yesterday and replaces every table, so the raw tables hold
exactly that run's window.

## Closed days

A day's rows depend only on the seed, the scale and that date, so the history
keeps reaching yesterday while the past stays put:

- Totals by event date (orders placed, refunds paid, spend, sessions, stock)
  are equal on every day two runs both cover. Refunds, returns and complaints
  belong to orders inside the window, so in a window's first 120 days they lose
  the ones of orders that have left it.
- "Closed" means order-date totals stop changing 120 days after the order.
  An order's later events (shipping, a complaint, a return, a refund) come
  within 120 days of it and show once a run's end date reaches them. An order
  on 1 March refunded on 20 April: 1 March's net sales change on 20 April, and
  from 29 June on they never change again.
- Patterns sit at calendar dates. Seasonal ones repeat every year: footwear
  size returns double from 1 July for 60 days, the best seller is out of stock
  for 21 days from 10 September, and paid social's share of paid spend climbs
  from 25% to 50% from 1 June until January's budget resets it. Structural
  ones happen once: footwear list prices rise 8% on 1 March 2025, and Meta's
  tracking change comes on 1 November 2025.
- The catalog is fixed: products launch up to 30 June 2026 and are
  discontinued up to 30 September 2026, so a window that ends later shows no
  newer launches or discontinuations.
- The window's first day still moves with `end_date`, so the sample replaces
  its tables where a real source merges: a merge never deletes, so the day
  that left the window would stay behind.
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
  earlier times 1.12. It covers whole calendar years, from 1 January of the year before the last
  day's year to 31 December of the last day's year.
- Marketplace orders and about 40% of store orders have no `customer_id`,
  though a customer record exists for each buyer.
- Only a received return resolved as `refund` has a refund; an exchange or
  store credit leaves the order `paid`.
- Every whole calendar month in the window has an accepted `size_too_small`
  return and one for another reason, so a small run's months split by return
  reason too. Where the draws leave one out, the month's first delivered order
  with no return sends a line back for it. Scales 0.1 and 1 draw both every month already.
- Test orders come from four staff customers, `cus_000001` to `cus_000004`,
  and never ship. Every other customer's id is the day of their first order
  and its number that day, such as `cus_202611030057`; orders and their lines
  are numbered the same way. Cancelled orders are voided within a day and
  never ship.
- A returning customer's first order can lie before the window, so a customer
  whose first order has left the window counts as new on their next one. That
  next order comes within 120 days of the window's start, so new-customer
  counts by day differ between runs only in the window's first 120 days.
- Gift card lines carry the shipping country's VAT rate like any other line,
  and gift cards have no stock.
- Stock follows the scale: a warehouse carries a variant expected to sell at
  least 1.2 units a year at the run's scale, and tops it up to 26 weeks of its
  expected sales, so weeks of cover, sell-through, dead stock and turnover
  read in the same band at scale 0.1 and 1 (`tests/test_sample_ecommerce_inventory.py`).
  Some restocks of a variant that has sold out are late, so a few variants are
  out of stock at month ends. The best seller is out of stock for 21 days from
  10 September every year: it is restocked with what it will sell before then.
- Every carried variant is counted and topped up once every two years, in a
  week of its own, so its stock from that count on depends on nothing before
  it. A discontinued variant's leftover goes back at its first count after it
  is discontinued.
- Returns do not go back on stock: units on hand move only with sales and
  receipts, so a Monday's count less the week's sales plus its receipts is
  the next Monday's count, but for a discontinued variant's leftover going
  back. Sales here are the lines of orders that are
  neither test nor cancelled, less lines refunded as `cancellation`; online
  orders sell from `wh_cph`, store orders from `wh_stores`.
