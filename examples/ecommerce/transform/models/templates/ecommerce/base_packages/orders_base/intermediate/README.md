# intermediate

Working steps between the staged orders and the order marts. Test orders are left out.

- `int_orders_base__calculate_order_line_amounts`: gross sales, discounts and net sales excl VAT per order line.
- `int_orders_base__calculate_refund_line_amounts`: money paid back excl VAT per refunded order line.
- `int_orders_base__calculate_order_line_refunds_and_returns`: units and money paid back and units returned per order line.
- `int_orders_base__calculate_order_deliveries`: time to ship, delivered and on time, and parcel costs per order.
- `int_orders_base__find_first_orders`: each customer's first order and the day of their second.
