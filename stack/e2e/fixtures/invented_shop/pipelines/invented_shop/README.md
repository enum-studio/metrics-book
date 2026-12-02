# invented_shop

## System
Two invented order headers held in this package. No requests or personal data.

## Auth
None.

## Resources
| Resource | Grain | Primary key | Write disposition | Cursor |
|---|---|---|---|---|
| orders | one row per order | id | merge | none, all rows returned |

## Schedule
On demand in the end-to-end test.

## Known quirks
Only headers are supplied. Line sales stay empty. Header totals sum to
35.8023 EUR. Missing money fields are zero. Unavailable cancellation and test
flags are false and marked unfilled. Other unavailable fields are null.
The fixture uses [dlt](https://github.com/dlt-hub/dlt) (Apache-2.0).

## Tests
Run `pytest pipelines/invented_shop/tests -q` from the project root. The test
loads the rows into DuckDB twice and proves the schema and merge behavior.
