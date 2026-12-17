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
   [Format a metric's values](https://metricsbook.io/docs/guides/catalog/#format-a-metrics-values). Use exactly three non-empty description sections, once each,
   in order: `Definition`, `When to use`, `Formula`, with no text before them.
   Put other names in Definition as "Also called ..." with a full stop.
   Each of those names points at one metric: no other visible metric in the
   project may have it as another name, label or key.
   When the label is too long for a tile, add one `**Short name:**` line after
   Formula, such as `**Short name:** Visits`: pages show it and say the label on
   hover. No other metric may have it as any of its names.
   Put nearby questions, metric links and caveats in When to use.
   Put the calculation, row grain and exclusions in Formula, linking every
   metric the AQL references by bare name. Link a shared-word look-alike in
   When to use if one exists.
   Preserve template labels when reusing a template metric.

For `average_order_value_excl_vat`, write:

```txt
description: '''
  **Definition:** The average net sales of one order, before refunds. Also called AOV or basket size.
  **When to use:** To see if customers spend more each time. For how many items they buy, use [[average_number_of_items_per_order]]. Refunds are not taken off, so the value does not fall as refunds arrive.
  **Formula:** [[total_net_sales_before_refunds_excl_vat]] divided by [[number_of_orders]]. One order per row; cancelled and test orders left out; VAT excluded.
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
