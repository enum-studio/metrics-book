# marts

The finished order tables that the sales, refund, return and retention metrics read.

- `fct_orders_base__orders`: one row per order placed, online and in store.
- `fct_orders_base__order_lines`: one row per item a customer ordered, with the amounts sales metrics add up.
- `fct_orders_base__order_costs`: one row per order and kind of cost: shipping, packaging and payment fees.
- `fct_orders_base__refund_lines`: one row per order line paid back in a refund.
- `fct_orders_base__returns`: one row per order line a customer sent back.
- `dim_orders_base__shipping_cities`: one row per city orders ship to, with its place on a map.
- `fct_orders_base__customer_months`: one row per customer and month, and whether they were active.
