# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_inventory_base__inventory_snapshots`: one row per stock count of a variant, warehouse and date.
- `stg_inventory_base__stock_receipts`: one row per delivery of one variant to one warehouse.
