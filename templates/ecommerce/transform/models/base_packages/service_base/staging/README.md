# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_service_base__complaints`: one row per service case, with order, contact channel, category and milestones.
