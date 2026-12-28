---
name: define-metric
description: Use when defining or changing a governed anfra metric, reusing template metrics where they fit and proving its total against raw data.
---

# Define a metric

If `.metrics_book/conventions.md` exists, read it first.
It changes only the style rules it lists, counts only when `mb check` passes,
and never overrides the core rules.

Read the project's AGENTS.md, [naming](.metrics_book/standards/naming.md) and
[modeling](.metrics_book/standards/modeling.md).
Read [metric concepts](https://metricsbook.io/docs/concepts/metrics/).
Use the [AML reference](https://amql.org/docs/reference/aml) and [AQL reference](https://amql.org/docs/reference/aql) for syntax.
amql.org is unversioned and does not name anfra; when it disagrees with the pin, trust `anfra validate` and the pinned skill's `type_definitions/`.

1. Search existing metrics, terms and the template before defining anything.
   Use `mb templates show ecommerce --json` to inspect the library.
   If a template metric fits, inspect its dependencies and preserve its
   provenance with `mb templates copy`; use its dry-run before insertion.
   A breakdown of an existing metric is a field in the query, not a metric:
   stop here and add the field if it is missing (naming.md, Breakdowns are not
   metrics). For one value of it, a page's tile, trend line or table column
   takes `where`.
   Ask only unsettled questions about what counts, dates, VAT and currency.
2. Use the anfra skills pinned by `skills.lock.yml`: `aml` for definitions,
   `aql` and `write-aql` for expressions, `validate-aql` for queries.
   Run `mb skills sync` if absent. The repository's standards win.
   Follow the semantic decisions for syntax the pinned anfra actually accepts.
3. Write a reconciliation test before the definition. For a known period,
   compare its total with raw data minus the exclusions the description names.
   Include zero denominators, missing rows and relevant date boundaries.
4. Name the metric by the naming standard and define it in exactly one
   dataset. Reuse hidden model measures for aggregations over mart columns.
   Keep ratios safe at zero. Period comparisons and currency conversion belong
   in queries. Choose the dataset by its domain and access requirements.
5. Give it a label, format and the required domain, unit, tier, direction and
   rollup tags. A format is Excel's: up to 4 `;` sections, each with an optional
   `[>=2]` condition and `[status:better|warning|worse]` chip tag; the fourth
   is for text and takes no condition. See
   [Format a metric's values](https://metricsbook.io/docs/guides/catalog/#format-a-metrics-values). Start the description with three non-empty sections,
   once each, in order: `Definition` (what the number is, one sentence, two at
   most), `Question` (as a person asks it) and `Formula` (the calculation in
   words, what one row is and which day it counts on), with no text before them.
   Then add the optional sections that have something to say, in this order, and
   say each fact in one of them only: `Decision`, `Left out` (one
   comma-separated line, no links), `Watch out` (a list, each item opening with
   the point as a short sentence), `Use instead` (one
   `- [words](/catalog/metrics/<dataset>/<metric>): what that one shows` line per
   metric), `When it moves` (what to check first, then the same link and
   `: same way`, `opposite way` or
   `either way`, a comma and why; each pair once in the project), `Short name`,
   `Also called` and `Read it by`.
   A critical or high metric is warned about a missing Decision, Watch out or
   When it moves.
   `Short name` is at most 30 characters, such as `**Short name:** Visits`: the
   metric's page and tiles show it. No other metric may have it as any of its
   names. Each name in `Also called` points at one metric: no other visible
   metric may have it as an alias, label or key.
   Link every metric the AQL references by bare name in Formula, in this form
   alone: `mb check` refuses any other and suggests the link to write. When another
   metric shares a word of the label, link one of them in Use instead.
   Preserve template labels when reusing a template metric.

For `average_order_value_excl_vat`, write:

```txt
description: '''
  **Definition:** What customers spend on items in one order, on average, before refunds.
  **Question:** Do customers spend more each time they order?
  **Formula:** [Net sales before refunds](/catalog/metrics/ecommerce_sales/total_net_sales_before_refunds_excl_vat) divided by [Orders](/catalog/metrics/ecommerce_sales/number_of_orders).
  **Left out:** shipping, VAT, gift cards, cancelled orders, test orders
  **Watch out:**
  - Refunds are not taken off. It does not fall when an order is sent back.
  **Use instead:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): how many items customers buy at a time
  **Also called:** AOV, basket size
'''
```

Run the reconciliation and dataset's golden query tests against sample data,
then `mb check`. Its semantic rules and anfra validation must pass.
Validation alone cannot prove that a model's columns exist or that joins
preserve totals; execute the queries too. Record intended closed-period
changes under `expected_changes`. Definitions change in git through review.

A north star or driver metric needs a golden query that asks for it, in
semantic/golden_queries/<dataset>.yml, or `mb check` refuses it.

Examples in a project with the ecommerce template installed:

- [Sales metrics and descriptions](../../../datasets/templates/ecommerce/ecommerce_sales.dataset.aml)
- [Hidden measures on a mart](../../../models/templates/ecommerce/orders_base/fct_orders_base__order_lines.model.aml)
