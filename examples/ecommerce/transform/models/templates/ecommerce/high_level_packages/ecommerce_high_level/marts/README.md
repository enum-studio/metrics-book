# marts

The finished profit, stock, campaign and customer tables of `ecommerce_high_level`, with the date, channel and country dimensions they share.

- `fct_ecommerce_high_level__order_line_profits`: profit per order line, with the cost of goods kept and the returns expected.
- `fct_ecommerce_high_level__variant_days`: stock counted, its value and units sold, returned and received per variant, warehouse and day.
- `fct_ecommerce_high_level__daily_campaign_results`: what each campaign cost, what its platform reported and what the shop attributes to it, per day.
- `fct_ecommerce_high_level__customer_lifetimes`: per customer, first and second order, value in 90 and 365 days and lifecycle stage.
- `fct_ecommerce_high_level__acquisition_cohorts`: per month of first orders, marketing spend, cost per customer and value per customer.
- `fct_ecommerce_high_level__cohort_months`: per cohort and month since first order, who ordered, net sales and gross profit per customer.
- `dim_ecommerce_high_level__dates`: one row per day spanning orders and target periods.
- `dim_ecommerce_high_level__channels`: the channels found in actuals or budgets.
- `dim_ecommerce_high_level__countries`: the shipping countries found in actuals or budgets.
- `dim_ecommerce_high_level__variant_grades`: each variant's ABC grade today.
