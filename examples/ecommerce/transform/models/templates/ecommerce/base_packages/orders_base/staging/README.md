# staging

Staging holds one `stg_` model per source table. Each is a contract: the columns and types the models downstream expect, filled from the project's own source.

- `stg_orders_base__orders`: one row per order, with customer, channel and status.
- `stg_orders_base__order_lines`: one row per item line, with quantity, prices and VAT rate.
- `stg_orders_base__order_discount_codes`: one row per discount code applied to an order.
- `stg_orders_base__refunds`: one row per refund transaction.
- `stg_orders_base__refund_lines`: one row per item line paid back in a refund.
- `stg_orders_base__returns`: one row per requested item return.
- `stg_orders_base__fulfillments`: one row per parcel, with the delivery promise and costs.
