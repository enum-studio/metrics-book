# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_web_analytics_base__web_sessions`: one row per day, channel and device, with sessions and counts reaching key steps.
