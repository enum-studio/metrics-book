---
title: Metrics
description: How the semantic layer defines each number once, in files in git, with a description an agent can read.
---

Define each metric once in your project. Pages, reports, the API and the MCP connector use the same definition. People and agents can look up what the number includes, how it is calculated and when to use it.

## The semantic layer

Metrics Book uses anfra, the engine from Holistics. The definition files in `semantic/` use AML. The expressions that calculate numbers use AQL. Use the skills pinned in your project and `anfra validate` to check which syntax your version accepts. [Holistics' AML and AQL reference](https://amql.org/)

- `semantic/models/` holds AML models that map the marts built by dbt.
- `semantic/datasets/` holds AML datasets that join models and define metrics. A dimension is a field you group or filter by, such as sales channel. A metric is a number you compute, such as total net sales.
- `semantic/apps/` holds HTML reports. `pages/` holds Pages composed from blocks. [Build Pages and reports](/docs/guides/pages/)

## One definition per metric

Each metric has a stable key, a display label, tags, a definition and a description. In the ecommerce template, `ecommerce_sales.total_net_sales_excl_vat` displays **Total net sales excl VAT** and calculates it from the order-lines model measure in AQL.

```txt
definition: @aql fct_orders_base__order_lines.total_net_sales_excl_vat ;;
```

Create a new metric when a business question needs a different calculation, such as sales before refunds. For a period comparison, query the same metric for two periods. For a breakdown, such as orders by channel, query the same metric with the field. Its definition stays the same, and neither is a metric of its own. `mb check` warns with `semantic.breakdown_metric` when a metric repeats another one for a single value of a field.

## Describe how to use the number

A metric description starts with three non-empty sections, each once and in this order.

| Section | What it answers |
|---|---|
| Definition | What the number means |
| When to use | Which question it answers and when to use a similar metric |
| Formula | How it is calculated, what one row represents and what is excluded |

Optional sections follow in this order. Use only the sections that help the reader.

| Section | What it adds |
|---|---|
| Why it matters | The reason to track the metric |
| Not for | Decisions or questions it cannot answer reliably |
| Short name | The one name tiles, chart labels and table headings show |
| Also called | Searchable aliases, separated by commas |
| Not the same as | Linked metrics that answer different questions |
| Caveats | How the number can mislead |
| Decisions | How a team uses the number |
| When it moves | What to check first and who acts |
| Moves with | Related metrics and how they tend to move together |
| Read it by | Dimensions to group or filter by |

Agents read the same sections. `search` and `get_dataset` show "Not the same as" beside each metric, so an agent can tell two look-alikes apart before it picks one. `get_metric` gives every section. `get_dataset` shows one line for each field, and the agent asks for the full text of the fields it picks.

For example, the net sales description in the ecommerce template includes these sections.

```txt
metric total_net_sales_excl_vat {
  label: 'Total net sales excl VAT'
  description: '''
    **Definition:** What customers paid for items after sale prices, discounts and refunds.
    **When to use:** To see sales.
    - For checkout, use [[total_order_value_incl_vat]].
    - For list prices, use [[total_gross_sales_excl_vat]].
    **Formula:** Sum item sales after discounts less item refunds, on the order's day.
    - One sold line per row.
    - Gift cards, cancelled and test orders left out.
    - Shipping and VAT excluded.
    **Also called:** net sales, net revenue, revenue
  '''
  definition: @aql fct_orders_base__order_lines.total_net_sales_excl_vat ;;
}
```

### Show a short name on pages

A label says exactly what a number is, so it can be too long for a tile. Add a **Short name** line to the metric's description, above **Also called**.

```txt
**Short name:** Sales
```

- Tiles, chart labels, table headings, the home's key numbers and exports show the short name. Hovering it shows the full one, and the catalog keeps showing the label.
- A metric without a short name shows its label, as before.
- A metric marked `hidden: true` in its dataset stays out of the catalog's lists and search, but a page that draws it still shows its short name and the same freshness chip as any other metric. `hidden` is a display flag, not access: a metric the reader may not see shows neither.
- A page's own `label:` replaces the short name on that page.
- Queries, filters, page addresses and CSV headings keep the metric's key, so a new short name breaks nothing.
- A short name is one plain name of at most 30 characters. `mb check` refuses a short name that another metric has as its short name, label, key or alias.
- Short names are compared without case, spaces or a last s, so "Visit" and "Visits" are one name.
- Each metric key must be unique across the project.

`mb check` checks section order, links, tags and naming. When another metric shares a word of the label, **When to use** must link at least one of those metrics with `[[metric_key]]`. **Formula** must link every metric referenced by bare key in the AQL. Keep aliases in **Also called**. A name points at one metric, so `mb check` refuses an alias that another visible metric has as its alias, label or key. The same holds between fields. `mb fmt` moves a legacy "Also called ..." sentence from **Definition** into that section.

Metric descriptions support paragraphs, lists, bold text, inline code and metric links. Self links, headings, raw HTML and images are refused. Metric links use unique project-wide keys, so renaming a label keeps links working. The Catalog shows calculation dependencies and mentions, and filters links by the viewer's access. Where a description is shown as one line, such as the hover on a tile or chart name, a search result, a catalog list or a Markdown export, each `[[metric_key]]` reads as the metric's name. A metric the reader may not see reads as "another metric". A full description, on a metric's own page and card, links each metric that has a page. One hidden in AML has none, so its label stands there as plain words, and a key the app cannot place reads as its words. The brackets are never shown. In lists, hovers and search, a metric hidden in AML reads as its key in words; the Markdown export names it, since it lists that metric's definition too. Use the complete section and tag rules pinned in your project for the version you run. [Standards](/docs/reference/standards/)

Average order value links both metrics used by its calculation.

```txt
description: '''
  **Definition:** The average net sales before refunds of one order.
  **When to use:** To see if customers spend more each time.
  - For how many items they buy, use [[average_number_of_items_per_order]].
  - For the price of one item, use [[average_sales_price_excl_vat]].
  **Formula:** [[total_net_sales_before_refunds_excl_vat]] divided by [[number_of_orders]].
  - One order per row, on the day placed.
  - Gift cards left out of sales but their orders count.
  - Cancelled and test orders left out.
  - Shipping and VAT excluded.
  **Also called:** AOV, basket size
'''
```

## Name metrics and terms

A metric key says what kind of number it is and what it counts. Use `number_of_orders` for a count, `total_net_sales_excl_vat` for a sum and `average_number_of_items_per_order` for a mean. Place qualifiers for deduction stage, basis, unit and VAT in that order. Money metrics end in `_excl_vat` or `_incl_vat`. Put common abbreviations such as AOV in **Also called**. [Standards](/docs/reference/standards/)

Define a business term on its AML dimension when it has a field, such as `is_cancelled_order` for Cancelled order. Put concepts such as Cohort in `terms/<term_key>.md`. The glossary combines both sources.

## Change a definition or an owner

Edit definitions in git and deploy them after review. Set the metric's owning team with an AML tag and assign a named person through the deployment. The named assignment takes effect without redeploying. [Document metrics and models](/docs/guides/catalog/)
