---
name: Cohort
aliases: [Customer cohort, Acquisition cohort]
related:
  - ecommerce_customers.cohort_retention_rate
  - ecommerce_customers.cohort_net_sales_retention_rate
  - ecommerce_customers.months_since_first_order
  - ecommerce_marketing.customer_lifetime_value_to_acquisition_cost_ratio
  - ecommerce_marketing.acquisition_cost_payback_period_in_months
domain: customers.retention
group: customers
owner: data@example.com
template: ecommerce@1
---

The identified customers whose first order fell in the same calendar month, followed together for as long as the data runs.

**Month 0** is the cohort's own month. Month 1 is the next one, so a customer who first ordered on 28 January and again on 3 February is retained in month 1.

**Who is in it:** identified customers only. A marketplace buyer, or a store buyer with no receipt email, has no known first order and so no cohort.

**What a cohort answers:** how many come back (`cohort_retention_rate`), how much they spend (`cohort_net_sales_retention_rate`), and whether they pay back what winning them cost (`customer_lifetime_value_to_acquisition_cost_ratio`, `acquisition_cost_payback_period_in_months`). The last two are set against the marketing spend of the cohort's own month, never against another period's. The retention rates use no spend.

**Finished cohorts only:** a cohort counts toward a 90 or 365 day figure once the window is over, so the newest months read blank. Blank is not zero.

**Example:** the September 2025 cohort has 77 customers. 29.9% of them ordered again within 90 days (`repeat_purchase_rate_within_90_days`). Each earned 174.03 EUR of gross profit in their first 365 days, 2.53 times the cost of winning them.

**Not the same as** a segment such as `lifecycle_stage`, which sorts customers by what they did most recently, not by when they started.
