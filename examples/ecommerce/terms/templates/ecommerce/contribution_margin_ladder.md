---
name: Contribution margin ladder
aliases: [Contribution ladder, CM1 to CM3, Contribution margin levels]
related:
  - ecommerce_profit.total_gross_profit_excl_vat
  - ecommerce_profit.total_expected_contribution_before_marketing_excl_vat
  - ecommerce_profit.total_expected_contribution_profit_excl_vat
  - ecommerce_profit.expected_contribution_margin_rate
  - ecommerce_profit.total_shipping_revenue_excl_vat
domain: profit.contribution
group: profit
owner: data@example.com
template: ecommerce@1
---

The three steps from net sales to what the shop keeps, each the one above it plus or minus named amounts.

| Step                               | Metric                                                  | Built from                                                                            |
| ---------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| CM1, gross profit                  | `total_gross_profit_excl_vat`                           | net sales less the cost of goods sold                                                 |
| CM2, contribution before marketing | `total_expected_contribution_before_marketing_excl_vat` | CM1 plus shipping revenue, less order costs, return costs and expected return losses  |
| CM3, contribution profit           | `total_expected_contribution_profit_excl_vat`           | CM2 less marketing spend                                                              |

**Example:** September 2026, in EUR. Net sales of 25,764.63 less goods sold of 9,931.87 is CM1 of 15,832.76. Add shipping revenue of 153.92. Take off order costs of 1,609.41, return costs of 260.34 and expected return losses of 1,413.29. CM2 is 12,703.64. Marketing spend of 5,450.04 leaves CM3 of 7,253.60, which is 28.2% of net sales (`expected_contribution_margin_rate`).

**Why it is a ladder:** CM3 is the finance root of the metric tree, and every step is an edge in `semantic/metric_tree/templates/ecommerce/metric_tree.yml`. `mb check` proves on sample data that the steps add up to it.

**Other tools label the steps differently.** Admetrics, Dema and Human put marketing in CM3, as this template does. Polar puts it in CM2. When a number from another tool disagrees, compare where marketing sits first.

**Not the same as** profit on the books, which carries overheads, salaries and tax. The ladder stops at what is left to run the shop on.
