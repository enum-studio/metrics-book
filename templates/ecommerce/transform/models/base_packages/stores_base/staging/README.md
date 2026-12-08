# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_stores_base__store_visits`: one row per day and store, with the visits recorded at the entrance.
