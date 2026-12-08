# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_products_base__products`: one row per catalogue product, with title, category, subcategory and brand.
- `stg_products_base__variants`: one row per variant, with SKU, size, colour, current prices and active flag.
