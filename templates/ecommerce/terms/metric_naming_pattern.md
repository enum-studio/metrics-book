---
template: ecommerce@1
name: Metric naming pattern
aliases: [Name pattern]
related:
  - ecommerce_sales.total_net_sales_excl_vat
  - ecommerce_sales.average_order_value_excl_vat
group: name_patterns
owner: data@example.com
---

A metric name reads as kind, subject, qualifier, VAT basis and currency, in that order.

In `total_net_sales_excl_vat`, `total` is the kind, `net_sales` is the subject and `excl_vat` is the VAT basis. This name needs no qualifier. The dataset uses one currency, so its format and description carry EUR.

Qualifiers name the deduction stage first, then the basis and then the unit. For example, `average_order_value_excl_vat` is an average of order value, with VAT excluded.
