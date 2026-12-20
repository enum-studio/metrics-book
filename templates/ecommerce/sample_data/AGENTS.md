# templates/ecommerce/sample_data

`sample_ecommerce`, the dlt source that generates the template's sample
data: an omnichannel fashion and home retailer in Denmark, Sweden, Germany
and the Netherlands, in EUR. It is a pipeline package like any project's,
and it is the example agents copy when they write a real source.

The contract is `docs/design/sample_data.md`: every resource, its primary
key, its columns and types, the sizes at scale 1, and the patterns the
template's metrics find. The generator, the anfra probe and the dbt models
build against it, so change it only together with all three.

The dlt standard in brief. In full: `docs/standards/pipelines.md`.

## The package

- `sample_ecommerce/__init__.py` defines `source`, the `@dlt.source` named
  `sample_ecommerce`, with `seed`, `scale` and `end_date` arguments.
- `sample_ecommerce/README.md` in the source README shape: system, auth,
  resources and their grain, schedule, known quirks.
- `tests/` beside it. This folder is not a workspace package; the tests'
  `conftest.py` puts it on `sys.path`.
- The runner loads it as pipeline `sample_ecommerce` into
  `raw_sample_ecommerce`.

The sample's dbt fillers and source declarations live in
`templates/ecommerce/transform/sample_models/`, separate from contract models.

## Rules here

- **Resources** are named for the objects, in the plural: `orders`,
  `order_lines`, `inventory_snapshots`.
- **Every resource declares** its `primary_key`, `write_disposition="replace"`,
  and column hints: every money column `decimal` (18, 4), every timestamp
  `timestamp` in UTC, every date `date`. The sample replaces because every run
  regenerates its whole history; a real source merges records that change
  (`docs/standards/pipelines.md`).
- **Lists load as JSON.** The source sets `max_table_nesting=0`, so an
  order's `discount_codes` and a refund's `refund_lines` are JSON columns on
  their rows. dbt staging unnests them; dlt makes no child table.
- **Raw stays as a source system would send it.** Source-style column names
  and amounts incl or excl VAT as the contract says; business names start
  in the dbt staging models.
- **Deterministic.** The same `(seed, scale, end_date)` gives exactly the
  same rows in the same order. Randomness comes only from `random.Random`
  instances seeded with the seed, and nothing reads the clock except to
  resolve a missing `end_date` to yesterday in UTC.
- **A day depends on its date alone.** Each area draws from a generator
  seeded with the seed, the area and the day, every pattern sits at a
  calendar date, and state that crosses days looks back a bounded number of
  days, so the window's start never changes a row of a day inside it. A
  month's kept returns read every order of each calendar month the window
  touches, so they depend on the month alone. The window's
  start does move new-customer counts: the marts call a customer new on their first
  order inside the window, so in the window's first 120 days a customer whose
  first order has left it counts as new again. Totals by event
  date (orders placed, refunds paid, spend, sessions, stock) are equal on every
  day two runs both cover; refunds count only orders inside the window, so in
  its first 120 days they lack those of orders that have left it. "Closed" means order-date totals stop changing 120
  days after the order: an order on 1 March refunded on 20 April changes
  1 March's net sales on 20 April, and from 29 June on they never change
  again. Keep every later event of an order within 120 days of it, draw it
  whatever the end date, and show it only once the end date reaches it;
  `tests/test_sample_ecommerce_closed_days.py` holds you to it.
- **No network, no secrets, no real personal data**: no names, addresses or
  phone numbers. The one personal column is the invented
  `customers.email`, `customer_<n>@example.com`, which the template tags `pii`
  so the sample shows masking.
- **It is sample data**, never called demo data.

## Check

```bash
uv run pytest templates/ecommerce/sample_data -q
uv run ruff check templates/ecommerce/sample_data
uv run mypy --strict templates/ecommerce/sample_data/sample_ecommerce
```

The tests prove determinism, closed days, the sizes, referential integrity,
every pattern in the contract, and that a real dlt load into DuckDB creates
every table with money as `DECIMAL(18,4)`.
