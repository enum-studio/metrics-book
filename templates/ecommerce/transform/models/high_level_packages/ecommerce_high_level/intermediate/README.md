# intermediate

The working steps behind the profit, stock and customer marts of `ecommerce_high_level`. They sit between the base marts and this package's marts.

- `int_ecommerce_high_level__find_order_line_unit_costs`: what one unit of each ordered item cost to buy in at the time of the order.
- `int_ecommerce_high_level__calculate_expected_return_rates`: the share of sales sent back in the year before, by product category, country and month.
- `int_ecommerce_high_level__calculate_daily_variant_movements`: units sold, returned and delivered per variant, warehouse and day.
- `int_ecommerce_high_level__create_variant_days`: one row for every day a variant could sell from a warehouse.
- `int_ecommerce_high_level__calculate_abc_grades`: each variant's ABC grade from its net sales over the last 365 days.
- `int_ecommerce_high_level__calculate_order_profits`: net sales after refunds and gross profit per order.
