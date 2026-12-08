# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_marketing_base__ad_spend`: one row per day, platform and campaign, with spend, delivery and reported conversions.
