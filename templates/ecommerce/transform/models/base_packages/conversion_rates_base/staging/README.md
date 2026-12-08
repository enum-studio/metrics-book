# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_conversion_rates_base__rates`: one row per published day and currency pair.
