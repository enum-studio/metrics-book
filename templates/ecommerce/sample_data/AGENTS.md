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
  same rows in the same order. Randomness comes only from
  `random.Random(seed)` instances, and nothing reads the clock except to
  resolve a missing `end_date` to yesterday in UTC.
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

The tests prove determinism, the sizes, referential integrity, every
pattern in the contract, and that a real dlt load into DuckDB creates every
table with money as `DECIMAL(18,4)`.
