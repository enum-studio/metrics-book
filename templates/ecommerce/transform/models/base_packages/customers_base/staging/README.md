# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_customers_base__customers`: one row per registered customer, with creation date, country and marketing consent.
