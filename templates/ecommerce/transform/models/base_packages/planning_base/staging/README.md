# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source. Published records win over other sources for their whole metric and day.

- `stg_planning_base__budget`: one row per source, period, planned metric, series and optional dimension value.
- `stg_planning_base__records_budget`: the published budget records from the `records` source, empty before the first load.
